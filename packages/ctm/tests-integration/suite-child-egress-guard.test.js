'use strict';

// The 2026-08 Codex network-approval spam escaped through test descendants. Node children
// inherited env vars but not the socket-guard preload; native `git commit` children also
// inherited the host's system core.hooksPath, whose managed hook queried a remote runtime
// config service. The suite now preloads the Node guard in every descendant and suppresses
// system Git config at the test bootstrap. These tests lock down both escape paths.
// See the child-egress canary.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const {
  NETWORK_GUARD_PATH,
  buildChildEnvWithNetworkGuard,
} = require('../bin/run-test-suite');

function runChild(script, env) {
  return spawnSync(process.execPath, ['-e', script], {
    env,
    encoding: 'utf8',
    timeout: 15_000,
  });
}

function makeAgentSentinelFixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-agent-sentinel-'));
  const marker = path.join(root, 'agent-ran');
  const agent = path.join(root, 'codex');
  const driver = path.join(root, 'driver');
  fs.writeFileSync(agent, '#!/bin/sh\nprintf reached > "$CTM_AGENT_SENTINEL"\n', { mode: 0o755 });
  fs.writeFileSync(driver, '#!/bin/sh\ncodex exec noop\n', { mode: 0o755 });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return { agent, driver, marker, root };
}

test('guard module exists at the path the runner injects', () => {
  assert.equal(fs.existsSync(NETWORK_GUARD_PATH), true, NETWORK_GUARD_PATH);
});

test('buildChildEnvWithNetworkGuard is idempotent and preserves existing NODE_OPTIONS', () => {
  const first = buildChildEnvWithNetworkGuard({ NODE_OPTIONS: '--max-old-space-size=256' });
  assert.ok(first.NODE_OPTIONS.includes('--max-old-space-size=256'));
  assert.ok(first.NODE_OPTIONS.includes(NETWORK_GUARD_PATH));
  const second = buildChildEnvWithNetworkGuard(first);
  assert.equal(second.NODE_OPTIONS, first.NODE_OPTIONS);
  assert.equal(second.CTM_NETWORK_MODE, 'local-only');
});

test('suite children cannot boot live Memda or inherit provider credentials', () => {
  const env = buildChildEnvWithNetworkGuard({
    PATH: process.env.PATH,
    MEMDA_DISABLED: '0',
    MEMDA_SUPERVISOR_DISABLED: '0',
    MEMDA_REPAIR_DISABLED: '0',
    CTM_SKIP_DOTENV: '0',
    CTM_DISABLE_MS_TUNNEL_RECOVERY: '0',
    ANTHROPIC_API_KEY: 'secret-anthropic',
    ANTHROPIC_AUTH_TOKEN: 'secret-token',
    ANTHROPIC_BASE_URL: 'https://provider.invalid',
    OPENAI_API_KEY: 'secret-openai',
    OPENAI_BASE_URL: 'https://provider.invalid',
    GEMINI_API_KEY: 'secret-gemini',
    GOOGLE_API_KEY: 'secret-google',
    MEMDA_AUTH_METHOD: 'oauth_proxy',
    MEMDA_PROVIDER: 'anthropic',
    MEMDA_MODEL: 'live-model',
  });

  assert.equal(env.CTM_TEST_HERMETIC, '1');
  assert.equal(env.CTM_TEST_AGENT_LAUNCH_DISABLED, '1');
  assert.equal(env.CTM_SKIP_DOTENV, '1');
  assert.equal(env.CTM_DISABLE_MS_TUNNEL_RECOVERY, '1');
  for (const key of [
    'ANTHROPIC_API_KEY',
    'ANTHROPIC_AUTH_TOKEN',
    'ANTHROPIC_BASE_URL',
    'OPENAI_API_KEY',
    'OPENAI_BASE_URL',
    'GEMINI_API_KEY',
    'GOOGLE_API_KEY',
    'MEMDA_AUTH_METHOD',
    'MEMDA_PROVIDER',
    'MEMDA_MODEL',
  ]) {
    assert.equal(env[key], undefined, `${key} must not escape into a suite child`);
  }
});

test('a child spawned with the runner env cannot open an external connection', () => {
  const env = buildChildEnvWithNetworkGuard({ PATH: process.env.PATH });
  const result = runChild(`
    const net = require('node:net');
    try {
      net.connect(443, 'blocked-egress.example.invalid');
      console.log('CONNECT_ALLOWED');
    } catch (err) {
      console.log('BLOCKED:' + err.code);
    }
  `, env);
  assert.match(result.stdout, /BLOCKED:CTM_EXTERNAL_NETWORK_DISABLED/,
    `child egress was not blocked (stdout=${result.stdout} stderr=${result.stderr})`);
});

test('the same child env still allows loopback connections', () => {
  const env = buildChildEnvWithNetworkGuard({ PATH: process.env.PATH });
  const result = runChild(`
    const net = require('node:net');
    const socket = net.connect(1, '127.0.0.1');
    socket.on('error', () => { console.log('LOOPBACK_ATTEMPTED'); process.exit(0); });
    socket.on('connect', () => { console.log('LOOPBACK_ATTEMPTED'); process.exit(0); });
  `, env);
  assert.match(result.stdout, /LOOPBACK_ATTEMPTED/,
    `loopback connect was blocked outright (stdout=${result.stdout} stderr=${result.stderr})`);
});

test('the test bootstrap prevents inherited system Git hooks from running in fixture repos', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-git-system-hooks-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const hooksDir = path.join(root, 'managed-hooks');
  const repoDir = path.join(root, 'repo');
  const marker = path.join(root, 'system-hook-ran');
  const systemConfig = path.join(root, 'system-gitconfig');
  fs.mkdirSync(hooksDir);
  fs.mkdirSync(repoDir);
  fs.writeFileSync(path.join(hooksDir, 'pre-commit'), [
    '#!/bin/sh',
    `: > ${JSON.stringify(marker)}`,
    '',
  ].join('\n'), { mode: 0o755 });
  fs.writeFileSync(systemConfig, `[core]\n\thooksPath = ${hooksDir}\n`);

  const childEnv = {
    ...process.env,
    GIT_CONFIG_SYSTEM: systemConfig,
    GIT_CONFIG_GLOBAL: '/dev/null',
  };
  delete childEnv.GIT_CONFIG_NOSYSTEM;

  const result = spawnSync(process.execPath, [
    '--require', path.join(__dirname, '..', 'tests', 'env-guard.js'),
    '-e', `
      const { execFileSync } = require('node:child_process');
      const repo = process.argv[1];
      const git = (args) => execFileSync('git', ['-C', repo, ...args], { stdio: 'pipe' });
      git(['init', '-q']);
      git(['config', 'user.email', 'ctm@example.invalid']);
      git(['config', 'user.name', 'CTM Test']);
      git(['config', 'commit.gpgsign', 'false']);
      git(['commit', '--allow-empty', '-q', '-m', 'fixture']);
    `,
    repoDir,
  ], {
    env: childEnv,
    encoding: 'utf8',
    timeout: 15_000,
  });

  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(fs.existsSync(marker), false,
    'a host-level core.hooksPath escaped into the test fixture repository');
});

test('the regression canary never performs an unguarded network attempt', () => {
  const env = buildChildEnvWithNetworkGuard({ PATH: process.env.PATH });
  const result = runChild(`
    const guard = require(${JSON.stringify(require.resolve('@memda/shared/network/external-network-guard'))});
    const policy = guard.createExternalNetworkPolicy(process.env);
    console.log(policy.allows('blocked-egress.example.invalid') ? 'ALLOWED' : 'BLOCKED_BY_POLICY');
  `, env);
  assert.match(result.stdout, /BLOCKED_BY_POLICY/, result.stdout + result.stderr);
});

test('suite descendants cannot launch a bare coding-agent executable', (t) => {
  const fixture = makeAgentSentinelFixture(t);
  const env = buildChildEnvWithNetworkGuard({
    PATH: fixture.root,
    CTM_AGENT_SENTINEL: fixture.marker,
  });
  const result = runChild(`
    const { spawnSync } = require('node:child_process');
    try {
      const child = spawnSync('codex', ['exec', 'noop'], { encoding: 'utf8' });
      console.log('AGENT_STATUS:' + child.status);
    } catch (error) {
      console.log('AGENT_BLOCKED:' + error.code);
    }
  `, env);

  assert.equal(fs.existsSync(fixture.marker), false,
    `suite child executed a coding agent (stdout=${result.stdout} stderr=${result.stderr})`);
  assert.match(result.stdout, /AGENT_BLOCKED:CTM_TEST_AGENT_LAUNCH_DISABLED/,
    result.stdout + result.stderr);
});

test('every Node child-process launch API fails closed for coding agents', (t) => {
  const fixture = makeAgentSentinelFixture(t);
  const env = buildChildEnvWithNetworkGuard({
    PATH: fixture.root,
    CTM_AGENT_SENTINEL: fixture.marker,
  });
  const result = runChild(`
    const childProcess = require('node:child_process');
    const attempts = [
      ['spawn', () => childProcess.spawn('codex', ['exec', 'noop'])],
      ['spawnSync', () => childProcess.spawnSync('codex', ['exec', 'noop'])],
      ['execFile', () => childProcess.execFile('codex', ['exec', 'noop'], () => {})],
      ['execFileSync', () => childProcess.execFileSync('codex', ['exec', 'noop'])],
      ['exec', () => childProcess.exec('codex exec noop', () => {})],
      ['execSync', () => childProcess.execSync('codex exec noop')],
    ];
    for (const [name, attempt] of attempts) {
      try {
        attempt();
        console.log(name + ':ALLOWED');
      } catch (error) {
        console.log(name + ':' + error.code);
      }
    }
  `, env);

  for (const method of ['spawn', 'spawnSync', 'execFile', 'execFileSync', 'exec', 'execSync']) {
    assert.match(result.stdout, new RegExp(`${method}:CTM_TEST_AGENT_LAUNCH_DISABLED`),
      result.stdout + result.stderr);
  }
  assert.equal(fs.existsSync(fixture.marker), false, result.stdout + result.stderr);
});

test('suite shell descendants resolve coding-agent names to a fail-closed shim', (t) => {
  const fixture = makeAgentSentinelFixture(t);
  const env = buildChildEnvWithNetworkGuard({
    PATH: fixture.root,
    CTM_AGENT_SENTINEL: fixture.marker,
  });
  const result = runChild(`
    const { spawnSync } = require('node:child_process');
    const child = spawnSync(${JSON.stringify('/bin/sh')}, [${JSON.stringify('-c')}, ${JSON.stringify('exec "$CTM_AGENT_DRIVER"')}], {
      env: { ...process.env, CTM_AGENT_DRIVER: ${JSON.stringify(fixture.driver)} },
      encoding: 'utf8',
    });
    console.log('DRIVER_STATUS:' + child.status);
  `, env);

  assert.equal(fs.existsSync(fixture.marker), false,
    `shell descendant bypassed the coding-agent guard (stdout=${result.stdout} stderr=${result.stderr})`);
  assert.notEqual(result.stdout.trim(), 'DRIVER_STATUS:0', result.stdout + result.stderr);
});

// =============================================================================================
// The fixed-env Codex spawn builders and the real
// provider/installer dials. The OWNER HARD REQUIREMENT is that with no active env proxy every env
// byte and every dial option is unchanged; with `NODE_USE_ENV_PROXY=1` + a proxy URL the builders
// gain the proxy block and the dials go through the proxy. This file already owns the suite's
// child-egress contract, so the spawn-env and child-dial cases live here. The inactive/active
// OPTION pairs live beside their modules; the real dials are in
// tests-integration/box-peer-direct.test.js.
// =============================================================================================

const http = require('node:http');
const net = require('node:net');
const { EventEmitter } = require('node:events');
const childProcess = require('node:child_process');
const modelAvailability = require('../lib/model-availability');

const EGRESS_LOOPBACK = '127.0.0.1';
const EGRESS_TMP_HOME = path.join(os.tmpdir(), 'ctm-egress-home');
const EGRESS_MODULE_ROOT = path.join(__dirname, '..');
const EGRESS_PROXY_KEYS = ['NODE_USE_ENV_PROXY', 'HTTPS_PROXY', 'HTTP_PROXY', 'https_proxy', 'http_proxy', 'NO_PROXY', 'no_proxy'];

/** Run `fn` with `values` overlaid on the 7 proxy env keys, restoring the exact bytes afterwards. */
async function withEgressEnv(values, fn) {
  const saved = new Map();
  for (const key of EGRESS_PROXY_KEYS) {
    saved.set(key, Object.prototype.hasOwnProperty.call(process.env, key) ? process.env[key] : null);
  }
  try {
    for (const key of EGRESS_PROXY_KEYS) delete process.env[key];
    for (const [key, value] of Object.entries(values)) process.env[key] = value;
    return await fn();
  } finally {
    for (const [key, value] of saved) {
      if (value === null) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

/** The measured shape of an active env proxy: the switch AND a proxy URL, NO_PROXY empty. */
function activeEgressEnv(proxyPort) {
  return {
    NODE_USE_ENV_PROXY: '1',
    HTTPS_PROXY: `http://${EGRESS_LOOPBACK}:${proxyPort}`,
    HTTP_PROXY: `http://${EGRESS_LOOPBACK}:${proxyPort}`,
    NO_PROXY: '',
  };
}

/** The exact pre-change env literal, computed independently of the module under test. */
function preChangeEgressEnv(extra) {
  return {
    PATH: process.env.PATH || '/usr/bin:/bin',
    HOME: EGRESS_TMP_HOME,
    CODEX_HOME: EGRESS_TMP_HOME,
    LANG: process.env.LANG || 'C',
    ...extra,
  };
}

const egressServers = [];
test.after(() => {
  for (const server of egressServers) {
    try { server.close(); } catch { /* expected: a fixture server already closed */ }
  }
});

function listenOnLoopback(server) {
  egressServers.push(server);
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, EGRESS_LOOPBACK, () => resolve(server.address().port));
  });
}

/**
 * A counting forward proxy: it records every request line the client sends it — an absolute-URI GET
 * for an `http:` target, a `CONNECT` for an `https:` one (Node's proxyEnv agent does both). It never
 * tunnels, so a proxied `https:` dial fails its TLS handshake AFTER the count, which is all the
 * counting tests need.
 */
async function countingProxy() {
  const hits = [];
  const server = http.createServer((req, res) => {
    hits.push(`${req.method} ${req.url}`);
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end('PROXY');
  });
  server.on('connect', (req, clientSocket) => {
    hits.push(`CONNECT ${req.url}`);
    clientSocket.write('HTTP/1.1 200 Connection established\r\n\r\n');
    clientSocket.on('error', () => { /* expected: the client abandons after the count */ });
    // Answer, then hang up: the count is the whole point, and a tunnel that is never completed keeps
    // the TLS leg from hanging on a ServerHello this proxy will never send.
    setImmediate(() => clientSocket.destroy());
  });
  const port = await listenOnLoopback(server);
  return { hits, port };
}

/** A plain TCP listener that counts connections and immediately lets them go (nothing TLS-aware). */
async function countingTarget() {
  const connections = { count: 0 };
  const server = net.createServer((socket) => {
    connections.count += 1;
    socket.on('error', () => { /* expected: a TLS handshake against a non-TLS listener */ });
    socket.destroy();
  });
  const port = await listenOnLoopback(server);
  return { port, connections };
}

/** A one-line JSON reporter, flushed before exit so a failure is never mistaken for a pass. */
const EGRESS_REPORT = 'const report = (v) => { process.stdout.write("CTM_RESULT " + JSON.stringify(v) + "\\n", () => process.exit(0)); };';
/** How long a real-dial child may take before it is killed and the test fails. */
const EGRESS_CHILD_DEADLINE_MS = 15_000;

function runEgressChild(code, extraEnv) {
  return new Promise((resolve) => {
    const child = childProcess.spawn(process.execPath, ['-e', code], {
      env: { PATH: process.env.PATH, HOME: process.env.HOME, ...extraEnv },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    let timedOut = false;
    // A child that never reports is a FAILED test, never a hung suite: the deadline is its own cap.
    const killTimer = setTimeout(() => {
      timedOut = true;
      try { child.kill('SIGKILL'); } catch { /* expected: the child already exited */ }
    }, EGRESS_CHILD_DEADLINE_MS);
    killTimer.unref();
    child.stdout.on('data', (chunk) => { out += chunk; });
    child.stderr.on('data', (chunk) => { err += chunk; });
    child.on('close', () => {
      clearTimeout(killTimer);
      resolve({ out: out.trim(), err: err.trim(), timedOut });
    });
  });
}

function parseEgressReport(result) {
  const line = result.out.split('\n').find((entry) => entry.startsWith('CTM_RESULT '));
  assert.ok(line, `the child reported nothing${result.timedOut ? ' (it hit the deadline)' : ''}; stderr=${result.err}`);
  return JSON.parse(line.slice('CTM_RESULT '.length));
}

/**
 * A `ws`/child_process-shaped fake: what `createBoundedRpc` + `terminateChild` need, nothing more.
 * It emits `close` on the next tick, so the RPC fails as `native_process_closed` at once instead of
 * waiting out a deadline — the env is captured at spawn time, which is all the cases below read.
 */
class EgressFakeChild extends EventEmitter {
  constructor() {
    super();
    this.exitCode = null;
    this.signalCode = null;
    this.pid = 424242;
    this.stdout = Object.assign(new EventEmitter(), { destroyed: false, setEncoding() {} });
    this.stderr = Object.assign(new EventEmitter(), { destroyed: false, resume() {} });
    this.stdin = Object.assign(new EventEmitter(), {
      destroyed: false,
      write(_chunk, cb) { if (typeof cb === 'function') cb(); return true; },
      end() {},
    });
    setImmediate(() => this.emit('close', 0, null));
  }

  kill() {
    this.exitCode = 0;
    setImmediate(() => this.emit('close', 0, null));
    return true;
  }
}

/**
 * Install a `codex`-intercepting child_process seam for ONE call, then restore both functions and
 * drop the two libs' cache entries so the next caller gets the real bindings again. Both modules
 * destructure `spawn`/`execFile` at load time, so the fresh `require` inside `run` is what binds the
 * fakes; nothing else in this file is affected.
 */
async function withCodexSpawnSeam({ spawnCapture, execFileCapture }, run) {
  const realSpawn = childProcess.spawn;
  const realExecFile = childProcess.execFile;
  childProcess.spawn = (command, args, options, ...rest) => {
    if (String(command).endsWith(`${path.sep}codex`) || String(command) === 'codex') {
      spawnCapture.options = options;
      spawnCapture.args = args;
      return new EgressFakeChild();
    }
    return realSpawn(command, args, options, ...rest);
  };
  childProcess.execFile = (file, args, options, callback) => {
    if (String(file).endsWith(`${path.sep}codex`) || String(file) === 'codex') {
      execFileCapture.options = options;
      const cb = typeof callback === 'function' ? callback : (typeof options === 'function' ? options : () => {});
      cb(new Error('probe refused by the egress test'), '', '');
      return undefined;
    }
    return realExecFile(file, args, options, callback);
  };
  try {
    return await run();
  } finally {
    childProcess.spawn = realSpawn;
    childProcess.execFile = realExecFile;
    delete require.cache[require.resolve('../lib/codex-source-handoff')];
    delete require.cache[require.resolve('../lib/harness-model-profile')];
  }
}

/** Drive `writeSourceHandoff` once and report the env it handed `child_process.spawn`. */
async function captureHandoffEnv(extra) {
  const capture = { options: null };
  return withCodexSpawnSeam({ spawnCapture: capture, execFileCapture: {} }, async () => {
    delete require.cache[require.resolve('../lib/codex-source-handoff')];
    const handoff = require('../lib/codex-source-handoff');
    const source = {
      executablePath: '/usr/local/bin/codex',
      homeDir: EGRESS_TMP_HOME,
      codexHome: EGRESS_TMP_HOME,
      workingDirectory: '/tmp/ctm-egress-work',
    };
    const checkpoint = { sourceThreadId: '11111111-2222-3333-4444-555555555555', lastTurnId: 'turn-1' };
    // No `timeoutMs`: the fake child never answers, and it closes at once, so the production deadline
    // is never shrunk (tools/test-timing-lint.js TM-6).
    const result = await withEgressEnv(extra, () => handoff.writeSourceHandoff(source, checkpoint, {}));
    assert.equal(result.ok, false, 'the fake child never answers the RPC');
    assert.ok(capture.options, 'spawn was reached');
    assert.deepEqual(capture.args, ['app-server', '-c', 'approval_policy="never"', '-c', 'sandbox_mode="read-only"']);
    return capture.options.env;
  });
}

/** Drive `_probeCatalog` once and report the env it handed `child_process.execFile`. */
async function captureCatalogEnv(extra) {
  const capture = { options: null };
  return withCodexSpawnSeam({ spawnCapture: {}, execFileCapture: capture }, async () => {
    delete require.cache[require.resolve('../lib/harness-model-profile')];
    const harnessProfile = require('../lib/harness-model-profile');
    const artifactRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-egress-s12-'));
    try {
      await withEgressEnv(extra, async () => {
        await assert.rejects(() => harnessProfile._probeCatalog({
          binaryPath: '/usr/local/bin/codex',
          catalogPath: path.join(artifactRoot, 'catalog.json'),
          artifactRoot,
          wireModelId: 'gpt-5-codex',
        }));
      });
    } finally {
      fs.rmSync(artifactRoot, { recursive: true, force: true });
    }
    assert.ok(capture.options && capture.options.env, 'execFile was reached with an env');
    return capture.options.env;
  });
}

test('inactive: the handoff fork env is byte-identical to the pre-change literal', async () => {
  const env = await captureHandoffEnv({});
  assert.deepEqual(env, preChangeEgressEnv({ CTM_PROCESS_ROLE: 'ctm-source-handoff' }));
});

test('active: the handoff fork env carries HTTPS_PROXY + NODE_USE_ENV_PROXY', async () => {
  const env = await captureHandoffEnv(activeEgressEnv(9996));
  assert.equal(env.NODE_USE_ENV_PROXY, '1');
  assert.equal(env.HTTPS_PROXY, `http://${EGRESS_LOOPBACK}:9996`);
  assert.equal(env.CTM_PROCESS_ROLE, 'ctm-source-handoff');
});

test('inactive: the catalog probe env is byte-identical to the pre-change literal', async () => {
  const env = await captureCatalogEnv({});
  assert.deepEqual(Object.keys(env).sort(), ['CODEX_HOME', 'HOME', 'PATH']);
  assert.equal(env.PATH, process.env.PATH);
  assert.equal(env.HOME, env.CODEX_HOME);
  assert.equal(path.basename(env.HOME), 'probe-home');
});

test('active: the catalog probe env carries HTTPS_PROXY + NODE_USE_ENV_PROXY', async () => {
  const env = await captureCatalogEnv(activeEgressEnv(9995));
  assert.equal(env.NODE_USE_ENV_PROXY, '1');
  assert.equal(env.HTTPS_PROXY, `http://${EGRESS_LOOPBACK}:9995`);
  assert.equal(path.basename(env.HOME), 'probe-home');
});

test('with an active proxy the real probe reaches the proxy and nothing else', async () => {
  const proxy = await countingProxy();
  const target = await countingTarget();
  const result = await withEgressEnv(activeEgressEnv(proxy.port), async () => {
    const probe = await modelAvailability.probeOrigin(`http://${EGRESS_LOOPBACK}:${target.port}/`);
    return { probe, hits: [...proxy.hits], targetCount: target.connections.count };
  });
  assert.ok(result.hits.length >= 1, `the probe must reach the proxy, saw ${JSON.stringify(result.hits)}`);
  assert.equal(result.targetCount, 0, 'the loopback target is reached only through the proxy');
});

test('inactive: downloadArchive hands its get NO options bag', async () => {
  const calls = [];
  const deps = {
    get: (...args) => {
      calls.push(args);
      return Promise.resolve({ statusCode: 200, headers: {}, body: 'x' });
    },
  };
  const installerSource = require('create-memda/lib/source');
  const dest = path.join(os.tmpdir(), `ctm-egress-s2-${process.pid}.tgz`);
  try {
    await withEgressEnv({}, () => installerSource.downloadArchive(deps, { url: 'https://github.com/o/r/archive/v1.tar.gz', dest }));
  } finally {
    fs.rmSync(dest, { force: true });
  }
  assert.equal(calls.length, 1);
  assert.equal(calls[0][1], undefined, 'no active proxy ⇒ the pre-change call carries no agent option');
});

test('active: downloadArchive hands its get the proxy agent', async () => {
  const https = require('node:https');
  const installerSource = require('create-memda/lib/source');
  const dest = path.join(os.tmpdir(), `ctm-egress-s2-active-${process.pid}.tgz`);
  // The agent is built with `proxyEnv: process.env` — a LIVE reference — so everything about it is
  // observed INSIDE the env window, never after it is restored.
  const seen = await withEgressEnv(activeEgressEnv(9998), async () => {
    let captured = null;
    const deps = { get: (url, options) => { captured = options; return Promise.resolve({ statusCode: 200, headers: {}, body: 'x' }); } };
    try {
      await installerSource.downloadArchive(deps, { url: 'https://github.com/o/r/archive/v1.tar.gz', dest });
    } finally {
      fs.rmSync(dest, { force: true });
    }
    return {
      isAgent: Boolean(captured && captured.agent instanceof https.Agent),
      proxyHttps: captured && captured.agent && captured.agent.options.proxyEnv
        ? captured.agent.options.proxyEnv.HTTPS_PROXY : null,
    };
  });
  assert.equal(seen.isAgent, true, 'the agent rides the raw GET');
  assert.equal(seen.proxyHttps, `http://${EGRESS_LOOPBACK}:9998`);
});

test('the handed agent is what the client uses — a real GET with it hits the proxy', async () => {
  const proxy = await countingProxy();
  // The child IS the single-hop GET contract packages/installer/bin/create-memda.js owes this module: it
  // forwards the options bag straight to `https.get`. The url carries no explicit port, so
  // `assertAllowedUrl` admits it and the dial is `CONNECT 127.0.0.1:443`.
  const code = `
    const https = require('node:https');
    const path = require('node:path');
    const { downloadArchive } = require(${JSON.stringify(path.join(EGRESS_MODULE_ROOT, '..', 'installer', 'lib', 'source.js'))});
    const rawGet = (url, options = {}) => new Promise((resolve, reject) => {
      const req = https.get(url, { headers: { 'user-agent': 'create-memda' }, ...options }, (res) => {
        resolve({ statusCode: res.statusCode, headers: res.headers, body: res });
      });
      req.on('error', reject);
    });
    ${EGRESS_REPORT}
    downloadArchive({ get: rawGet }, {
      url: 'https://${EGRESS_LOOPBACK}/x', dest: path.join(require('node:os').tmpdir(), 'ctm-egress-s2-child.tgz'),
      allowedHosts: ['${EGRESS_LOOPBACK}'], maxRedirects: 0,
    }).then(
      (final) => report({ settled: 'resolved', final }),
      (error) => report({ settled: 'rejected', message: String(error && error.message) }),
    );
  `;
  const result = await runEgressChild(code, activeEgressEnv(proxy.port));
  const report = parseEgressReport(result);
  assert.equal(report.settled, 'rejected', 'the counting proxy never tunnels, so the TLS leg must fail');
  assert.ok(proxy.hits.length >= 1, `expected a proxied dial, saw ${JSON.stringify(proxy.hits)}`);
  assert.match(proxy.hits[0], /^CONNECT 127\.0\.0\.1:443$/, 'the agent dials the PROXY, not the origin host');
});

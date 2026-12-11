'use strict';

// @test-inputs: ../lib/microsoft-dev-tunnel-setup.js ../lib/tailscale-setup.js ../lib/host-fseventsd-sampler.js ../lib/host-identity-access.js ../lib/process-launch.js

// The TIMER-driven native launches go through lib/process-launch.js:
//
//   In a unit test with _setBrokerForTest, each of the modules' DEFAULT launcher runs through
//   the broker (never node:child_process, whose Linux fork() blocks the calling thread while it
//   copies the page tables of a 3-4 GB CTM).
//
// Three launchers are proved here; the other two sites (lib/fleet-resolver-tick.js,
// lib/program/attention-sweeps.js) are covered by their own test files, which prove the same
// swap for the program drain's git probes.
//
// Two proof shapes, because the modules differ:
//   * The macOS fseventsd sampler has NO host-identity gate, so its production default launcher
//     is exercised end to end against a FAKE broker client installed with `_setBrokerForTest` — the
//     same seam tests-integration/process-launch.test.js uses. Nothing is spawned.
//   * The devtunnel and tailscale launchers gate the real-process default on `hostIdentityAccessAllowed()`
//     (`lib/host-identity-access.js`: only the primary CTM instance may touch the developer's tunnel
//     CLIs; a test process never may). The DEFAULT binding is therefore observed the way the landed
//     fleet-update test observes its own swap (tests-integration/fleet-update-status.test.js):
//     `require.cache` stubs for `./process-launch` and `./host-identity-access` are installed BEFORE a
//     fresh copy of the module is loaded, so the module's own default launcher really binds the
//     stub — and the stub only RECORDS (it never calls child_process), so no real CLI runs.
//
// Tier: unit. No process is spawned, no port is opened, no wall clock is read, no session or DB is
// touched.

const { test, describe, after } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const processLaunch = require('../lib/process-launch');
const hostIdentityAccess = require('../lib/host-identity-access');
const sampler = require('../lib/host-fseventsd-sampler');

const LIB = path.join(__dirname, '..', 'lib');
const DEV_TUNNEL_REL = 'microsoft-dev-tunnel-setup.js';
const TAILSCALE_REL = 'tailscale-setup.js';
// Static require/resolve literals (dynamic-require-lint): each target names its own path and loader.
const DEV_TUNNEL_TARGET = { path: require.resolve('../lib/microsoft-dev-tunnel-setup'), load: () => require('../lib/microsoft-dev-tunnel-setup') };
const TAILSCALE_TARGET = { path: require.resolve('../lib/tailscale-setup'), load: () => require('../lib/tailscale-setup') };
const T0 = 1_700_000_000_000;

after(() => {
  processLaunch._setBrokerForTest(null);
});

/**
 * A fake spawn-broker client: every request is answered in-process and remembered. This is the
 * object shape lib/process-launch.js's brokered path uses (`start`/`request`/`cancel`/`close`).
 */
function fakeBroker(answer) {
  const calls = [];
  return {
    calls,
    async start() {},
    status() {
      return { ready: true, pid: 4242, inFlight: 0, restarts: 0, exited: 0, lastError: '' };
    },
    request(req) {
      calls.push(req);
      return Promise.resolve(answer(req));
    },
    cancel() {},
    async close() {},
  };
}

/** A recording stand-in for lib/process-launch: remembers every call, async callbacks, no spawn. */
function recordingLauncher(stdout = '') {
  const calls = [];
  return {
    calls,
    stub: {
      execFile: (file, args, options, callback) => {
        calls.push({ file, args, options });
        // Async on purpose: a real execFile never calls back before its caller has returned.
        setImmediate(() => callback(null, stdout, ''));
        return { pid: 0, on() { return this; }, once() { return this; } };
      },
    },
  };
}

/**
 * Load a FRESH copy of `rel` whose `./process-launch` is `launcher.stub` and whose
 * `./host-identity-access` allows host-identity reads, run `fn` with it, then restore BOTH
 * `require.cache` entries (the stub is never left behind for another test or file).
 *
 * The identity stub is what makes the module's OWN default launcher reachable at all in a test
 * process; it is safe precisely because the launcher is the recording stub — the module never
 * reaches node:child_process here.
 */
async function withLauncherStub(target, launcher, fn) {
  const modulePath = target.path;
  const launchPath = require.resolve('../lib/process-launch');
  const identityPath = require.resolve('../lib/host-identity-access');
  const saved = {
    module: require.cache[modulePath],
    launch: require.cache[launchPath],
    identity: require.cache[identityPath],
  };
  const cached = (id, filename, exports) => ({ id, filename, loaded: true, exports });
  require.cache[launchPath] = cached(launchPath, launchPath, launcher.stub);
  require.cache[identityPath] = cached(identityPath, identityPath, {
    ...hostIdentityAccess,
    hostIdentityAccessAllowed: () => true,
  });
  delete require.cache[modulePath];
  try {
    return await fn(target.load());
  } finally {
    if (saved.module) require.cache[modulePath] = saved.module;
    else delete require.cache[modulePath];
    if (saved.launch) require.cache[launchPath] = saved.launch;
    else delete require.cache[launchPath];
    if (saved.identity) require.cache[identityPath] = saved.identity;
    else delete require.cache[identityPath];
  }
}

describe('the timer launchers run through lib/process-launch', () => {
  test('host-fseventsd-sampler: the default launcher is brokered end to end', async () => {
    const client = fakeBroker((req) => (req.file === 'pgrep'
      ? { code: 0, signal: null, stdout: '4242\n', stderr: '' }
      : { code: 0, signal: null, stdout: '4242  2262M 637M\n', stderr: '' }));
    processLaunch._setBrokerForTest(client);
    try {
      const brokeredBefore = processLaunch.status().brokered;
      // No `execFile` injection: this is the module's own default launcher.
      const sample = await sampler.sampleOnce({ now: () => T0 });

      assert.equal(processLaunch.status().brokered, brokeredBefore + 2, 'both sampler children were counted brokered');
      assert.equal(processLaunch.status().nativeFallback, 0, 'nothing fell back to node:child_process');
      assert.deepEqual(client.calls.map((call) => [call.file, ...call.args]), [
        ['pgrep', '-x', 'fseventsd'],
        ['top', '-l', '1', '-pid', '4242', '-stats', 'pid,mem,cmprs'],
      ]);
      assert.equal(sample.pid, 4242);
      assert.equal(sample.memBytes, 2262 * 1024 ** 2);
    } finally {
      processLaunch._setBrokerForTest(null);
    }
  });

  test('microsoft-dev-tunnel-setup: the default launcher is lib/process-launch.execFile', async () => {
    const launcher = recordingLauncher('0.5.0\n');
    await withLauncherStub(DEV_TUNNEL_TARGET, launcher, async (devtunnel) => {
      const detect = await devtunnel.detectMicrosoftDevTunnelSetup();
      assert.ok(launcher.calls.length >= 1, 'the detection really launched through the broker launcher');
      assert.equal(launcher.calls[0].file, 'devtunnel', 'the devtunnel read launches `devtunnel`');
      assert.deepEqual(launcher.calls[0].args, ['--version'], 'the args stay an ARRAY');
      assert.equal(launcher.calls[0].options.encoding, 'utf8');
      assert.equal(launcher.calls[0].options.timeout, 2500, 'the bounded 2.5 s budget is unchanged');
      assert.equal(launcher.calls[0].options.maxBuffer, 256 * 1024);
      assert.ok(launcher.calls[0].options.env, 'the caller env (the Go-Live PATH pass-through) still rides along');
      for (const call of launcher.calls) {
        assert.ok(['devtunnel', 'ps', 'pgrep'].includes(call.file), `unexpected launcher target ${call.file}`);
      }
      assert.equal(typeof detect, 'object');
      assert.equal(detect.version, '0.5.0', 'the launcher result is parsed as before');
    });
  });

  test('tailscale-setup: the default launcher is lib/process-launch.execFile', async () => {
    const launcher = recordingLauncher(`${JSON.stringify({ BackendState: 'Running', TailscaleIPs: [] })}\n`);
    await withLauncherStub(TAILSCALE_TARGET, launcher, async (tailscale) => {
      const setup = await tailscale.detectTailscaleSetup();
      assert.equal(launcher.calls.length, 1);
      assert.equal(launcher.calls[0].file, 'tailscale');
      assert.deepEqual(launcher.calls[0].args, ['status', '--json']);
      assert.equal(launcher.calls[0].options.encoding, 'utf8');
      assert.equal(launcher.calls[0].options.maxBuffer, 2 * 1024 * 1024);
      assert.equal(setup.installed, true, 'the JSON probe result is parsed as before');
    });
  });
});

describe('the user-action spawns stay native (not timer launches)', () => {
  for (const rel of [DEV_TUNNEL_REL, TAILSCALE_REL]) {
    test(`${rel} binds spawn from child_process and execFile from process-launch`, () => {
      const source = fs.readFileSync(path.join(LIB, rel), 'utf8');
      assert.match(source, /const \{ spawn: spawnCb \} = require\('child_process'\);/, 'the long-lived host spawn stays node-native');
      assert.match(source, /const \{ execFile: execFileCb \} = require\('\.\/process-launch'\);/, 'the reads go through the broker launcher');
    });
  }
});

'use strict';

const assert = require('node:assert/strict');
const { fork } = require('node:child_process');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { finished } = require('node:stream/promises');

const {
  detectManagedMicrosoftDevTunnel,
  appendManagedTunnelHostEvent,
  applyMicrosoftDevTunnelSetup,
  checkMicrosoftDevTunnelAvailability,
  checkMicrosoftDevTunnelLoginStatus,
  classifyDevTunnelHostEventText,
  clearMicrosoftDevTunnelTraffic,
  detectMicrosoftDevTunnelSetup,
  disableMicrosoftDevTunnelKeepAwake,
  enableMicrosoftDevTunnelKeepAwake,
  getMicrosoftDevTunnelKeepAwakeStatus,
  inspectManagedTunnelProcess,
  getTrafficInspection,
  hasAnonymousConnectAccess,
  installMicrosoftDevTunnelCli,
  inspectMicrosoftTunnelAccess,
  loadKeepAwakeState,
  loadManagedTunnelState,
  loadLoginProcessState,
  logoutMicrosoftDevTunnelUser,
  microsoftDevTunnelProbeDiagnosis,
  nextManagementBackoff,
  MANAGEMENT_BACKOFF_FLOOR_MS,
  MANAGEMENT_BACKOFF_CAP_MS,
  EDGE_BLOCK_MAX_MS,
  EDGE_BLOCK_RECHECK_MS,
  ACCOUNT_LIMITS_CHECK_INTERVAL_MS,
  parseDevtunnelLimits,
  parseDevtunnelShow,
  readMicrosoftTunnelMeter,
  readMicrosoftAccountLimits,
  edgeBlockSuppressesProbe,
  parseDevTunnelAccessEntries,
  parseDevTunnelUrls,
  parseTunnelEdgeRateLimit,
  parseDevTunnelLoginHints,
  parseDevTunnelBrowserAuthUrl,
  parseDevTunnelUserShow,
  parseDevTunnelVersion,
  devTunnelVersionAtLeast,
  isTunnelOwnershipError,
  DEVTUNNEL_MIN_VERSION,
  startMicrosoftDevTunnelInstall,
  probeMicrosoftDevTunnelPublicAccess,
  probeMicrosoftDevTunnelPublicAccessWithRetries,
  recordMicrosoftDevTunnelTraffic,
  PUBLIC_PROBE_INTERVAL_MS,
  resetMicrosoftDevTunnelPrivateAccess,
  restoreMicrosoftDevTunnelHost,
  sanitizeRequestPath,
  startMicrosoftDevTunnelLogin,
  stopMicrosoftDevTunnel,
} = require('../lib/microsoft-dev-tunnel-setup');
const { clusterFromOrigin, clusterPinFallback, pinnedHostTunnelId } = require('../lib/devtunnel-cluster-pin');
const { createDevTunnelSingleton } = require('../lib/devtunnel-singleton');
const { waitFor } = require('../../../tools/wait-for');

// ONE file-level temp root, removed in after(). Every case below makes its own
// directory INSIDE it, so a run of this file adds a single $TMPDIR entry (and a killed runner adds
// one, not ninety-two) instead of one per case.
let tempRoot;
test.before(() => {
  tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-devtunnel-test-'));
});
test.after(() => {
  fs.rmSync(tempRoot, { recursive: true, force: true });
});

test('managed process inspection reports ps failure as static unknown, never stale/dead', async () => {
  const inspected = await inspectManagedTunnelProcess({ pid: process.pid, tunnel_id: 'ctm-process-check' }, {
    execFile: async () => { throw new Error('private injected process inspection text'); },
  });
  assert.equal(inspected.process_state, 'unknown');
  assert.equal(inspected.running, false);
  assert.equal(inspected.process_verified, false);
  assert.equal(inspected.stale_pid, false);
  assert.equal(inspected.pid_running, true);
  assert.doesNotMatch(inspected.process_error, /private injected process inspection text/);
});

test('restore, availability, and stop preserve saved state when process ownership is unknown', async () => {
  for (const action of [restoreMicrosoftDevTunnelHost, checkMicrosoftDevTunnelAvailability, stopMicrosoftDevTunnel]) {
    const tmp = fs.mkdtempSync(path.join(tempRoot, 'ctm-devtunnel-unknown-api-'));
    const statePath = path.join(tmp, 'microsoft-dev-tunnel', 'managed-tunnel.json');
    const state = {
      version: 1,
      tunnel_id: 'ctm-unknownowner',
      pid: process.pid,
      desired_running: true,
      origin: 'https://saved-3456.usw2.devtunnels.ms',
      mobile_url: 'https://saved-3456.usw2.devtunnels.ms/m/',
    };
    fs.mkdirSync(path.dirname(statePath), { recursive: true });
    fs.writeFileSync(statePath, JSON.stringify(state));
    const before = fs.readFileSync(statePath, 'utf8');
    const kills = [];
    const result = await action({
      configDir: tmp,
      execFile: async () => { throw new Error('private injected process inspection text'); },
      kill: (...args) => kills.push(args),
    });
    assert.equal(result.ok, false, `${action.name} should fail closed`);
    assert.equal(result.error_code, 'devtunnel_connector_unknown');
    assert.equal(result.management_state, 'unknown');
    assert.equal(fs.readFileSync(statePath, 'utf8'), before);
    assert.deepEqual(kills, []);
    assert.doesNotMatch(JSON.stringify(result), /private injected process inspection text/);
    if (action === restoreMicrosoftDevTunnelHost) assert.equal(result.restored, false);
    if (action === checkMicrosoftDevTunnelAvailability) {
      assert.equal(result.checked, true);
      assert.equal(result.recovered, false);
      assert.equal(result.reason, 'connector_unknown');
    }
    if (action === stopMicrosoftDevTunnel) assert.equal(result.stopped, false);
  }
});

test('apply short-circuits an unknown tracked process before cloud commands, kill, or spawn', async () => {
  const tmp = fs.mkdtempSync(path.join(tempRoot, 'ctm-devtunnel-apply-unknown-'));
  const statePath = path.join(tmp, 'microsoft-dev-tunnel', 'managed-tunnel.json');
  fs.mkdirSync(path.dirname(statePath), { recursive: true });
  fs.writeFileSync(statePath, JSON.stringify({ version: 1, pid: process.pid, desired_running: true }));
  const before = fs.readFileSync(statePath, 'utf8');
  const calls = [];
  const kills = [];
  const spawned = [];
  const result = await applyMicrosoftDevTunnelSetup({}, {
    configDir: tmp,
    execFile: async (file, args) => {
      calls.push([file, args]);
      if (file === 'ps') throw new Error('private injected process inspection text');
      if (args[0] === '--version') return { stdout: 'devtunnel 1.0.0\n' };
      if (args[0] === 'user' && args[1] === 'show') return { stdout: 'Logged in as owner@example.com\n' };
      return { stdout: '' };
    },
    kill: (...args) => kills.push(args),
    spawn: (...args) => { spawned.push(args); throw new Error('spawn must not run'); },
  });
  assert.equal(result.error_code, 'devtunnel_connector_unknown');
  assert.equal(result.management_state, 'unknown');
  assert.equal(fs.readFileSync(statePath, 'utf8'), before);
  assert.deepEqual(kills, []);
  assert.deepEqual(spawned, []);
  assert.ok(!calls.some(([, args]) => ['create', 'port', 'access'].includes(args[0])));
  assert.doesNotMatch(JSON.stringify(result), /private injected process inspection text/);
});

test('fresh apply maps failed cold census to connector unknown and never spawns a host', async () => {
  const tmp = fs.mkdtempSync(path.join(tempRoot, 'ctm-devtunnel-cold-census-'));
  const spawned = [];
  const result = await applyMicrosoftDevTunnelSetup({}, {
    configDir: tmp,
    execFile: async (file, args) => {
      // Census shape: pgrep names a candidate, then `ps -o … -p` fails --
      // a census failure that is not pgrep's "no process matched".
      if (file === 'pgrep') return { stdout: '51001\n' };
      if (file === 'ps') throw new Error('private injected census failure');
      if (args[0] === '--version') return { stdout: 'devtunnel 1.0.0\n' };
      if (args[0] === 'user' && args[1] === 'show') return { stdout: 'Logged in as owner@example.com\n' };
      return { stdout: '' };
    },
    spawn: (...args) => { spawned.push(args); throw new Error('spawn must not run'); },
  });
  assert.equal(result.error_code, 'devtunnel_connector_unknown');
  assert.equal(result.management_state, 'unknown');
  assert.deepEqual(spawned, []);
  assert.doesNotMatch(JSON.stringify(result), /private injected census failure/);
});

test('replacement preflight refuses an ambiguous host census before kill, cloud mutation, or spawn', async () => {
  const scenarios = [
    { name: 'apply header repair', action: applyMicrosoftDevTunnelSetup, passthrough: false },
    { name: 'restore header repair', action: restoreMicrosoftDevTunnelHost, passthrough: false },
    { name: 'restore forced restart', action: restoreMicrosoftDevTunnelHost, passthrough: true, forceRestart: true },
  ];
  const observations = [];
  for (const scenario of scenarios) {
    const tmp = fs.mkdtempSync(path.join(tempRoot, 'ctm-devtunnel-kill-after-census-'));
    const statePath = path.join(tmp, 'microsoft-dev-tunnel', 'managed-tunnel.json');
    const tunnelId = 'ctm-oldheader123';
    const state = {
      version: 1,
      pid: process.pid,
      tunnel_id: tunnelId,
      desired_running: true,
      origin: 'https://oldheader123-3456.usw2.devtunnels.ms',
      mobile_url: 'https://oldheader123-3456.usw2.devtunnels.ms/m/',
      host_header_mode: 'passthrough',
    };
    fs.mkdirSync(path.dirname(statePath), { recursive: true });
    fs.writeFileSync(statePath, JSON.stringify(state));
    const before = fs.readFileSync(statePath, 'utf8');
    const kills = [];
    const spawned = [];
    const mutations = [];
    const commandLine = `devtunnel host ${tunnelId}${scenario.passthrough
      ? ' --host-header unchanged --origin-header unchanged' : ''}`;
    const ambiguousCensus = `${process.pid} 1 00:00:05 ${commandLine}\n2002 1 00:00:01 /untrusted/bin/devtunnel host ${tunnelId}\n`;
    const result = await (scenario.action === applyMicrosoftDevTunnelSetup
      ? scenario.action({}, {
        configDir: tmp,
        execFile: async (file, args) => {
          if (file === 'pgrep') return { stdout: `${process.pid}\n2002\n` };
          if (file === 'ps' && args[0] === '-o') return { stdout: ambiguousCensus };
          if (file === 'ps') return { stdout: commandLine };
          if (args[0] === '--version') return { stdout: 'devtunnel 1.0.0\n' };
          if (args[0] === 'user' && args[1] === 'show') return { stdout: 'Logged in as owner@example.com\n' };
          if (['create', 'port', 'access'].includes(args[0]) && args[0] !== 'access' || args[0] === 'access' && args[1] !== 'list') mutations.push(args);
          return { stdout: '' };
        },
        kill: (...args) => kills.push(args),
        spawn: (...args) => { spawned.push(args); throw new Error('spawn must not run'); },
      })
      : scenario.action({
        configDir: tmp,
        forceRestart: scenario.forceRestart,
        execFile: async (file, args) => {
          if (file === 'pgrep') return { stdout: `${process.pid}\n2002\n` };
          if (file === 'ps' && args[0] === '-o') return { stdout: ambiguousCensus };
          if (file === 'ps') return { stdout: commandLine };
          if (args[0] === 'user' && args[1] === 'show') return { stdout: 'Logged in as owner@example.com\n' };
          if (['create', 'port', 'access'].includes(args[0]) && (args[0] !== 'access' || args[1] !== 'list')) mutations.push(args);
          return { stdout: '' };
        },
        kill: (...args) => kills.push(args),
        spawn: (...args) => { spawned.push(args); throw new Error('spawn must not run'); },
      }));
    observations.push({
      scenario: scenario.name,
      error_code: result.error_code,
      kills,
      spawned,
      mutations,
      stateUnchanged: fs.readFileSync(statePath, 'utf8') === before,
    });
  }
  assert.ok(observations.every((entry) => entry.error_code === 'devtunnel_connector_unknown'
    && entry.kills.length === 0 && entry.spawned.length === 0 && entry.mutations.length === 0 && entry.stateUnchanged),
  JSON.stringify(observations));
});

test('fresh setup treats an existing host without saved origin as unknown and never reaps or adopts it', async () => {
  const tmp = fs.mkdtempSync(path.join(tempRoot, 'ctm-devtunnel-unconfigured-host-'));
  const spawned = [];
  const killed = [];
  const result = await applyMicrosoftDevTunnelSetup({ tunnel_id: 'ctm-unconfiguredhost' }, {
    configDir: tmp,
    execFile: async (file, args) => {
      if (file === 'pgrep') return { stdout: '51009\n' };
      if (file === 'ps' && args[0] === '-o') {
        return { stdout: '51009 1 00:00:05 devtunnel host ctm-unconfiguredhost\n' };
      }
      if (file === 'ps') return { stdout: '' };
      if (args[0] === '--version') return { stdout: 'devtunnel 1.0.0\n' };
      if (args[0] === 'user' && args[1] === 'show') return { stdout: 'Logged in as owner@example.com\n' };
      return { stdout: '' };
    },
    spawn: (...args) => { spawned.push(args); throw new Error('spawn must not run'); },
    kill: (...args) => killed.push(args),
  });
  assert.equal(result.error_code, 'devtunnel_connector_unknown');
  assert.equal(result.management_state, 'unknown');
  assert.deepEqual(spawned, []);
  assert.deepEqual(killed, []);
  assert.equal(fs.existsSync(path.join(tmp, 'microsoft-dev-tunnel', 'managed-tunnel.json')), false);
});

test('restore preserves saved PID and origin bytes when the cold census fails', async () => {
  const tmp = fs.mkdtempSync(path.join(tempRoot, 'ctm-devtunnel-restore-census-'));
  const statePath = path.join(tmp, 'microsoft-dev-tunnel', 'managed-tunnel.json');
  const state = {
    version: 1,
    tunnel_id: 'ctm-restoreunknown',
    pid: 2147483647,
    desired_running: true,
    origin: 'https://saved-3456.usw2.devtunnels.ms',
    mobile_url: 'https://saved-3456.usw2.devtunnels.ms/m/',
  };
  fs.mkdirSync(path.dirname(statePath), { recursive: true });
  fs.writeFileSync(statePath, JSON.stringify(state));
  const before = fs.readFileSync(statePath, 'utf8');
  const spawned = [];
  const result = await restoreMicrosoftDevTunnelHost({
    configDir: tmp,
    execFile: async (file, args) => {
      // The census reaches `ps -o … -p` and fails there (not pgrep's missing-match exit).
      if (file === 'pgrep') return { stdout: '2147483647\n' };
      if (file === 'ps' && args[0] === '-o') throw new Error('private injected census failure');
      if (args[0] === 'user' && args[1] === 'show') return { stdout: 'Logged in as owner@example.com\n' };
      return { stdout: '' };
    },
    spawn: (...args) => { spawned.push(args); throw new Error('spawn must not run'); },
    kill: () => { throw new Error('kill must not run'); },
  });
  assert.equal(result.error_code, 'devtunnel_connector_unknown');
  assert.equal(result.restored, false);
  assert.equal(fs.readFileSync(statePath, 'utf8'), before);
  assert.deepEqual(spawned, []);
  assert.doesNotMatch(JSON.stringify(result), /private injected census failure/);
});

function waitForChildMessage(child, type) {
  return new Promise((resolve) => {
    const onMessage = (message) => {
      if (message && message.type === type) {
        child.off('message', onMessage);
        resolve(message);
      }
    };
    child.on('message', onMessage);
  });
}

function waitForAnyChildMessage(child, types) {
  return new Promise((resolve) => {
    const onMessage = (message) => {
      if (message && types.includes(message.type)) {
        child.off('message', onMessage);
        resolve(message);
      }
    };
    child.on('message', onMessage);
  });
}

async function stopFixtureChild(child) {
  if (!child || (child.exitCode !== null && child.exitCode !== undefined)) return;
  child.send({ type: 'shutdown' });
  await new Promise((resolve) => child.once('exit', resolve));
}

test('parseDevTunnelUrls extracts public and inspect URLs', () => {
  const parsed = parseDevTunnelUrls(
    'Hosting port 3456 at https://abc123-3456.usw2.devtunnels.ms/ and inspect it at https://abc123-3456-inspect.usw2.devtunnels.ms/',
    3456
  );
  assert.equal(parsed.origin, 'https://abc123-3456.usw2.devtunnels.ms');
  assert.equal(parsed.mobile_url, 'https://abc123-3456.usw2.devtunnels.ms/m/');
  assert.equal(parsed.inspect_url, 'https://abc123-3456-inspect.usw2.devtunnels.ms/');
});

test('parseDevTunnelUrls selects only URLs whose parsed hostname is under the provider domain', () => {
  for (const text of [
    'https://fixture.devtunnels.ms.attacker.example',
    'https://attacker.example/?url=fixture.devtunnels.ms',
    'https://fixture.devtunnels.ms@attacker.example',
    'attackerhttps://fixture.devtunnels.ms',
  ]) {
    const parsed = parseDevTunnelUrls(text, 3456);
    assert.equal(parsed.origin, '', text);
    assert.equal(parsed.origin_url, '', text);
  }
  assert.equal(parseDevTunnelUrls('https://fixture.usw2.devtunnels.ms', 3456).origin, 'https://fixture.usw2.devtunnels.ms');
  assert.equal(parseDevTunnelUrls('https://fixture-inspect.usw2.devtunnels.ms/path', 3456).inspect_url, 'https://fixture-inspect.usw2.devtunnels.ms/path/');
});

test('parseDevTunnelUserShow handles signed-in and signed-out output', () => {
  assert.deepEqual(parseDevTunnelUserShow('Logged in as owner@example.com using Microsoft.'), {
    signed_in: true,
    provider: 'microsoft',
    account: {
      display: 'owner@example.com',
      raw: 'Logged in as owner@example.com using Microsoft.',
    },
  });
  assert.equal(parseDevTunnelUserShow('', 'not logged in').signed_in, false);
});

test('parseDevTunnelUserShow reports the observed Microsoft or GitHub provider', () => {
  assert.equal(parseDevTunnelUserShow('Logged in as owner@example.com using Microsoft.').provider, 'microsoft');
  assert.equal(parseDevTunnelUserShow('Logged in as ExampleUser using GitHub.').provider, 'github');
  assert.equal(parseDevTunnelUserShow('Logged in as owner@example.com').provider, undefined);
  assert.equal(parseDevTunnelUserShow('', 'GitHub token refresh failed.').provider, undefined,
    'error text must not be treated as positive provider evidence');
});

test('parseDevTunnelUserShow treats refresh failures as signed out', () => {
  const parsed = parseDevTunnelUserShow('', 'GitHub token refresh failed.');
  assert.equal(parsed.signed_in, false);
  assert.equal(parsed.account, null);
  assert.match(parsed.error, /GitHub token refresh failed/);
});

test('parseDevTunnelUserShow fails closed on command/probe failures (no false sign-in)', () => {
  // The real-world regression: a mid-login `devtunnel user show` probe times out
  // and the only text is the exec error message. This MUST NOT read as signed in,
  // otherwise CTM declares the device login "verified" before the user finishes it
  // and then tries to create the tunnel anonymously ("Anonymous does not have
  // 'create' access scope").
  const cmdFail = parseDevTunnelUserShow('', 'Command failed: devtunnel user show');
  assert.equal(cmdFail.signed_in, false);
  assert.equal(cmdFail.account, null);
  assert.equal(cmdFail.indeterminate, true);

  const timeout = parseDevTunnelUserShow('', 'spawn devtunnel ETIMEDOUT');
  assert.equal(timeout.signed_in, false);
  assert.equal(timeout.indeterminate, true);

  // Empty output is no evidence either way -> signed out (and indeterminate).
  const empty = parseDevTunnelUserShow('', '');
  assert.equal(empty.signed_in, false);
  assert.equal(empty.indeterminate, true);

  // Unfamiliar / unrelated output must not be optimistically treated as signed in.
  const garbage = parseDevTunnelUserShow('Tunnel service error: Request not permitted.', '');
  assert.equal(garbage.signed_in, false);
});

test('parseDevTunnelUserShow still recognizes genuine signed-in output', () => {
  // Regression guard: positive evidence (account line / email) still reads as signed
  // in, and a confirmed sign-in is never flagged indeterminate.
  const named = parseDevTunnelUserShow('Logged in as ExampleUser using GitHub.');
  assert.equal(named.signed_in, true);
  assert.equal(named.account.display, 'Logged in as ExampleUser using GitHub.');
  assert.equal(named.indeterminate, undefined);

  const email = parseDevTunnelUserShow('Logged in as owner@example.com');
  assert.equal(email.signed_in, true);
  assert.equal(email.account.display, 'owner@example.com');
});

test('checkMicrosoftDevTunnelLoginStatus does not fake a session when the user-show probe fails mid-login', async () => {
  const tmp = fs.mkdtempSync(path.join(tempRoot, 'ctm-devtunnel-login-race-test-'));
  const setupDir = path.join(tmp, 'microsoft-dev-tunnel');
  fs.mkdirSync(setupDir, { recursive: true });
  // Device-code login in flight: the code is shown, but the user has not yet
  // completed the browser step.
  fs.writeFileSync(path.join(setupDir, 'login-process.json'), JSON.stringify({
    version: 1,
    running: true,
    provider: 'microsoft',
    provider_label: 'Microsoft',
    command: 'devtunnel user login -e -d',
    login_url: 'https://login.microsoft.com/device',
    device_code: 'TEST-CODE',
  }));

  const result = await checkMicrosoftDevTunnelLoginStatus({
    configDir: tmp,
    includeSetup: false,
    // The `devtunnel user show` probe times out / fails while the device login is
    // still pending: empty streams, only a generic exec error message.
    execFile: async (file, args) => {
      assert.equal(args.join(' '), 'user show');
      throw new Error('Command failed: devtunnel user show');
    },
  });

  assert.equal(result.ok, false);
  assert.equal(result.signed_in, false);

  const state = loadLoginProcessState({ configDir: tmp });
  assert.equal(state.signed_in, false, 'must not flip to signed in on a failed probe');
  assert.ok(!state.verified_at, 'must not stamp verified_at without positive evidence');
  assert.ok(!state.finished_at, 'must not declare the login finished on a failed probe');
});

test('checkMicrosoftDevTunnelLoginStatus preserves a known-good session when a probe transiently fails', async () => {
  const tmp = fs.mkdtempSync(path.join(tempRoot, 'ctm-devtunnel-login-blip-test-'));
  const setupDir = path.join(tmp, 'microsoft-dev-tunnel');
  fs.mkdirSync(setupDir, { recursive: true });
  fs.writeFileSync(path.join(setupDir, 'managed-tunnel.json'), JSON.stringify({
    version: 1,
    tunnel_id: 'ctm-test',
    host_events: [],
  }));
  fs.writeFileSync(path.join(setupDir, 'login-process.json'), JSON.stringify({
    version: 1,
    running: false,
    provider: 'microsoft',
    provider_label: 'Microsoft',
    signed_in: true,
    account: { display: 'owner@example.com' },
    account_display: 'owner@example.com',
    verified_at: '2026-06-13T00:00:00.000Z',
  }));

  const result = await checkMicrosoftDevTunnelLoginStatus({
    configDir: tmp,
    includeSetup: false,
    execFile: async () => { throw new Error('Command failed: devtunnel user show'); },
  });

  // A single failed probe is not proof the credential expired -> stay signed in and
  // do NOT log a spurious credential_expired transition (which would trigger
  // recovery / re-pair notifications).
  assert.equal(result.signed_in, true);
  const state = loadLoginProcessState({ configDir: tmp });
  assert.equal(state.signed_in, true);
  const managed = loadManagedTunnelState({ configDir: tmp });
  const events = (managed && managed.host_events) || [];
  assert.ok(!events.some((e) => e.type === 'credential_expired'),
    'a transient probe failure must not record a credential_expired event');
});

test('checkMicrosoftDevTunnelLoginStatus corrects a stale persisted provider from positive CLI evidence', async () => {
  const tmp = fs.mkdtempSync(path.join(tempRoot, 'ctm-devtunnel-login-provider-test-'));
  const setupDir = path.join(tmp, 'microsoft-dev-tunnel');
  fs.mkdirSync(setupDir, { recursive: true });
  fs.writeFileSync(path.join(setupDir, 'login-process.json'), JSON.stringify({
    version: 1,
    running: false,
    provider: 'github',
    provider_label: 'GitHub',
    signed_in: true,
    account: { display: 'OldGitHubUser' },
  }));

  const result = await checkMicrosoftDevTunnelLoginStatus({
    configDir: tmp,
    includeSetup: false,
    execFile: async () => ({
      stdout: 'Logged in as owner@example.com using Microsoft.\n',
      stderr: '',
    }),
  });

  assert.equal(result.signed_in, true);
  assert.equal(result.provider, 'microsoft');
  const state = loadLoginProcessState({ configDir: tmp });
  assert.equal(state.provider, 'microsoft');
  assert.equal(state.provider_label, 'Microsoft');
  assert.equal(state.account_display, 'owner@example.com');
});

test('checkMicrosoftDevTunnelLoginStatus returns edge-triggered credential transitions', async () => {
  const tmp = fs.mkdtempSync(path.join(tempRoot, 'ctm-devtunnel-login-transition-test-'));
  const setupDir = path.join(tmp, 'microsoft-dev-tunnel');
  fs.mkdirSync(setupDir, { recursive: true });
  fs.writeFileSync(path.join(setupDir, 'login-process.json'), JSON.stringify({
    version: 1,
    provider: 'github',
    provider_label: 'GitHub',
    signed_in: false,
  }));

  const restored = await checkMicrosoftDevTunnelLoginStatus({
    configDir: tmp,
    includeSetup: false,
    execFile: async () => ({ stdout: 'Logged in as ExampleUser using GitHub.\n', stderr: '' }),
  });
  assert.equal(restored.transition, 'signed_in');
  assert.equal(restored.login_restored, true);
  assert.equal(restored.management_state, 'healthy');

  const steady = await checkMicrosoftDevTunnelLoginStatus({
    configDir: tmp,
    includeSetup: false,
    execFile: async () => ({ stdout: 'Logged in as ExampleUser using GitHub.\n', stderr: '' }),
  });
  assert.equal(steady.transition, '');
  assert.equal(steady.login_restored, false);
});

test('parseDevTunnelLoginHints extracts sign-in URL and device code', () => {
  const hints = parseDevTunnelLoginHints('Open https://microsoft.com/devicelogin and enter the code ABCD-EFGH to sign in.');
  assert.equal(hints.login_url, 'https://microsoft.com/devicelogin');
  assert.equal(hints.device_code, 'ABCD-EFGH');
  const githubHints = parseDevTunnelLoginHints('Browse to https://github.com/login/device and enter the code: TEST-CODE');
  assert.equal(githubHints.login_url, 'https://github.com/login/device');
  assert.equal(githubHints.device_code, 'TEST-CODE');
});

test('parseDevTunnelAccessEntries detects anonymous connect access', () => {
  const entries = parseDevTunnelAccessEntries(JSON.stringify({
    accessControlEntries: [
      { type: 'deny', subjects: ['anonymous'], scopes: ['connect'] },
      { subjects: [{ type: 'anonymous' }], scopes: ['connect'], accessType: 'allow' },
    ],
  }));
  assert.equal(entries.length, 2);
  assert.equal(hasAnonymousConnectAccess(JSON.stringify({ accessControlEntries: entries })), true);
  assert.equal(hasAnonymousConnectAccess(JSON.stringify({ accessControlEntries: [{ subjects: ['anonymous'], scopes: ['manage'], accessType: 'allow' }] })), false);
});

test('startMicrosoftDevTunnelLogin defaults to Microsoft on fresh state and opens browser URL', async () => {
  const tmp = fs.mkdtempSync(path.join(tempRoot, 'ctm-devtunnel-login-test-'));
  const calls = [];
  let notifyEmitted;
  const emitted = new Promise((resolve) => { notifyEmitted = resolve; });
  const spawn = (file, args) => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.pid = file === 'devtunnel' ? 98765 : 98766;
    calls.push([file, args]);
    if (file === 'devtunnel') {
      process.nextTick(() => {
        child.stdout.emit('data', 'Use a web browser to open https://microsoft.com/devicelogin and enter the code: TEST-CODE\n');
        notifyEmitted();
      });
    }
    return child;
  };

  const started = startMicrosoftDevTunnelLogin({ device_code: true }, {
    configDir: tmp,
    platform: 'darwin',
    spawn,
  });
  assert.equal(started.ok, true);
  // Fresh install with no prior login state: recommended default is Microsoft (-e),
  // whose tokens refresh silently (GitHub device logins expire on an hours scale).
  assert.ok(calls.some(([file, args]) => file === 'devtunnel' && args.join(' ') === 'user login -e -d'));

  // The stub's data events run production onData synchronously, which writes the state file (:160).
  await emitted;
  const state = loadLoginProcessState({ configDir: tmp });
  assert.equal(state.provider, 'microsoft');
  assert.equal(state.provider_label, 'Microsoft');
  assert.equal(state.login_url, 'https://microsoft.com/devicelogin');
  assert.equal(state.device_code, 'TEST-CODE');
  assert.equal(state.opened_url, 'https://microsoft.com/devicelogin');
  assert.ok(calls.some(([file, args]) => file === 'open' && args[0] === 'https://microsoft.com/devicelogin'));
});

test('startMicrosoftDevTunnelLogin with no explicit provider sticks to the last-used provider', async () => {
  const tmp = fs.mkdtempSync(path.join(tempRoot, 'ctm-devtunnel-login-sticky-test-'));
  const calls = [];
  const spawn = (file, args) => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.pid = 98770 + calls.length;
    calls.push([file, args]);
    return child;
  };

  // First login explicitly chose GitHub.
  startMicrosoftDevTunnelLogin({ device_code: true, provider: 'github' }, { configDir: tmp, platform: 'darwin', spawn });
  assert.ok(calls.some(([file, args]) => file === 'devtunnel' && args.join(' ') === 'user login -g -d'));

  // A later providerless login (e.g. the one-click Reconnect health action) must
  // NOT silently switch account types.
  calls.length = 0;
  startMicrosoftDevTunnelLogin({ device_code: true, force_new: true }, { configDir: tmp, platform: 'darwin', spawn });
  assert.ok(calls.some(([file, args]) => file === 'devtunnel' && args.join(' ') === 'user login -g -d'));
  const state = loadLoginProcessState({ configDir: tmp });
  assert.equal(state.provider, 'github');

  // An explicit switch to Microsoft still works.
  calls.length = 0;
  startMicrosoftDevTunnelLogin({ device_code: true, provider: 'microsoft', force_new: true }, { configDir: tmp, platform: 'darwin', spawn });
  assert.ok(calls.some(([file, args]) => file === 'devtunnel' && args.join(' ') === 'user login -e -d'));
});

test('startMicrosoftDevTunnelLogin verifies GitHub account after successful device login exit', async () => {
  const tmp = fs.mkdtempSync(path.join(tempRoot, 'ctm-devtunnel-login-check-test-'));
  const calls = [];
  const execFile = async (file, args) => {
    calls.push([file, args]);
    if (file === 'devtunnel' && args.join(' ') === 'user show') {
      return { stdout: 'Logged in as ExampleUser using GitHub.\n', stderr: '' };
    }
    return { stdout: '', stderr: '' };
  };
  const spawn = (file, args) => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.pid = file === 'devtunnel' ? 98801 : 98802;
    calls.push([file, args]);
    if (file === 'devtunnel') {
      process.nextTick(() => {
        child.stdout.emit('data', 'Browse to https://github.com/login/device and enter the code: TEST-CODE\n');
        child.stdout.emit('data', 'Logged in as ExampleUser using GitHub.\n');
        child.emit('exit', 0, null);
      });
    }
    return child;
  };

  const started = startMicrosoftDevTunnelLogin({ device_code: true, provider: 'github' }, {
    configDir: tmp,
    execFile,
    openLoginUrl: false,
    spawn,
  });

  assert.equal(started.ok, true);
  await waitFor(() => loadLoginProcessState({ configDir: tmp })?.signed_in, {
    label: 'the login-process state reports signed_in',
  });
  const state = loadLoginProcessState({ configDir: tmp });
  assert.equal(state.running, false);
  assert.equal(state.signed_in, true);
  assert.equal(state.account.display, 'Logged in as ExampleUser using GitHub.');
  assert.ok(state.verified_at);
  assert.ok(calls.some(([file, args]) => file === 'devtunnel' && args.join(' ') === 'user show'));
});

test('checkMicrosoftDevTunnelLoginStatus can verify sign-in on demand', async () => {
  const tmp = fs.mkdtempSync(path.join(tempRoot, 'ctm-devtunnel-login-manual-check-test-'));
  const setupDir = path.join(tmp, 'microsoft-dev-tunnel');
  fs.mkdirSync(setupDir, { recursive: true });
  fs.writeFileSync(path.join(setupDir, 'login-process.json'), JSON.stringify({
    version: 1,
    running: false,
    provider: 'github',
    provider_label: 'GitHub',
    command: 'devtunnel user login -g -d',
    login_url: 'https://github.com/login/device',
    device_code: 'TEST-CODE',
    finished_at: '2026-05-31T23:55:29.000Z',
    exit_code: 0,
  }));

  const result = await checkMicrosoftDevTunnelLoginStatus({
    configDir: tmp,
    includeSetup: false,
    execFile: async (file, args) => {
      assert.equal(file, 'devtunnel');
      assert.equal(args.join(' '), 'user show');
      return { stdout: 'Logged in as ExampleUser using GitHub.\n', stderr: '' };
    },
  });

  assert.equal(result.ok, true);
  assert.equal(result.signed_in, true);
  assert.equal(result.account.display, 'Logged in as ExampleUser using GitHub.');
  assert.equal(result.login.signed_in, true);
});

test('startMicrosoftDevTunnelLogin still supports explicit Microsoft device login', async () => {
  const tmp = fs.mkdtempSync(path.join(tempRoot, 'ctm-devtunnel-login-ms-test-'));
  const calls = [];
  const spawn = (file, args) => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.pid = file === 'devtunnel' ? 98769 : 98770;
    calls.push([file, args]);
    return child;
  };

  const started = startMicrosoftDevTunnelLogin({ device_code: true, provider: 'microsoft' }, {
    configDir: tmp,
    platform: 'darwin',
    spawn,
  });
  assert.equal(started.ok, true);
  assert.ok(calls.some(([file, args]) => file === 'devtunnel' && args.join(' ') === 'user login -e -d'));
  const state = loadLoginProcessState({ configDir: tmp });
  assert.equal(state.provider, 'microsoft');
  assert.equal(state.provider_label, 'Microsoft');
});

test('startMicrosoftDevTunnelLogin reuses a fresh matching in-flight login', async () => {
  const tmp = fs.mkdtempSync(path.join(tempRoot, 'ctm-devtunnel-login-reuse-test-'));
  const setupDir = path.join(tmp, 'microsoft-dev-tunnel');
  fs.mkdirSync(setupDir, { recursive: true });
  fs.writeFileSync(path.join(setupDir, 'login-process.json'), JSON.stringify({
    version: 1,
    pid: process.pid,
    running: true,
    provider: 'github',
    provider_label: 'GitHub',
    command: 'devtunnel user login -g -d',
    started_at: new Date().toISOString(),
    login_url: 'https://github.com/login/device',
    device_code: '1111-2222',
  }));
  const spawn = () => {
    throw new Error('should not spawn a second login');
  };

  const started = startMicrosoftDevTunnelLogin({ device_code: true, provider: 'github' }, {
    configDir: tmp,
    spawn,
  });

  assert.equal(started.ok, true);
  assert.equal(started.reused, true);
  assert.equal(started.login.pid, process.pid);
  assert.equal(started.login.device_code, '1111-2222');
});

test('startMicrosoftDevTunnelLogin force_new replaces a reusable in-flight device code', async () => {
  const tmp = fs.mkdtempSync(path.join(tempRoot, 'ctm-devtunnel-login-regenerate-test-'));
  const setupDir = path.join(tmp, 'microsoft-dev-tunnel');
  fs.mkdirSync(setupDir, { recursive: true });
  fs.writeFileSync(path.join(setupDir, 'login-process.json'), JSON.stringify({
    version: 1,
    pid: process.pid,
    running: true,
    provider: 'github',
    provider_label: 'GitHub',
    command: 'devtunnel user login -g -d',
    started_at: new Date().toISOString(),
    login_url: 'https://github.com/login/device',
    device_code: 'OLD-CODE',
  }));
  const calls = [];
  const kills = [];
  let notifyEmitted;
  const emitted = new Promise((resolve) => { notifyEmitted = resolve; });
  const spawn = (file, args) => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.pid = file === 'devtunnel' ? 98771 : 98772;
    calls.push([file, args]);
    if (file === 'devtunnel') {
      process.nextTick(() => {
        child.stdout.emit('data', 'Browse to https://github.com/login/device and enter the code: NEW1-CODE\n');
        notifyEmitted();
      });
    }
    return child;
  };

  const started = startMicrosoftDevTunnelLogin({ device_code: true, provider: 'github', force_new: true }, {
    configDir: tmp,
    platform: 'darwin',
    spawn,
    kill: (pid, signal) => kills.push([pid, signal]),
  });

  assert.equal(started.ok, true);
  assert.notEqual(started.reused, true);
  assert.deepEqual(kills[0], [-process.pid, 'SIGTERM']);
  assert.ok(calls.some(([file, args]) => file === 'devtunnel' && args.join(' ') === 'user login -g -d'));

  // The stub's data events run production onData synchronously, which writes the state file (:160).
  await emitted;
  const state = loadLoginProcessState({ configDir: tmp });
  assert.equal(state.pid, 98771);
  assert.equal(state.device_code, 'NEW1-CODE');
});

test('logoutMicrosoftDevTunnelUser signs out and preserves the last-used provider for relogin', async () => {
  const tmp = fs.mkdtempSync(path.join(tempRoot, 'ctm-devtunnel-logout-test-'));
  const calls = [];
  const execFile = async (file, args) => {
    calls.push([file, args]);
    const joined = args.join(' ');
    if (joined === 'user logout') return { stdout: 'Logged out\n', stderr: '' };
    if (joined === '--version') return { stdout: 'Tunnel CLI version: 1.0.0\n', stderr: '' };
    if (joined === 'user show') return { stdout: 'not logged in\n', stderr: '' };
    return { stdout: '', stderr: '' };
  };
  // Seed a GitHub login so logout has a last-used provider to preserve.
  const spawn = (file, args) => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.pid = 98760;
    calls.push([file, args]);
    return child;
  };
  startMicrosoftDevTunnelLogin({ device_code: true, provider: 'github' }, { configDir: tmp, platform: 'darwin', spawn });

  const result = await logoutMicrosoftDevTunnelUser({ configDir: tmp, execFile });

  assert.equal(result.ok, true);
  assert.equal(result.setup.signed_in, false);
  assert.ok(calls.some(([file, args]) => file === 'devtunnel' && args.join(' ') === 'user logout'));
  const state = loadLoginProcessState({ configDir: tmp });
  // Provider stays GitHub: the next sign-in (and the one-click Reconnect action)
  // must default to the same account type the user last chose.
  assert.equal(state.provider, 'github');
  assert.equal(state.provider_label, 'GitHub');
  assert.equal(state.command, 'devtunnel user logout');
  assert.equal(state.running, false);
  assert.ok(state.signed_out_at);
});

test('startMicrosoftDevTunnelLogin starts with fresh logs and reports expired device code', async () => {
  const tmp = fs.mkdtempSync(path.join(tempRoot, 'ctm-devtunnel-login-expired-test-'));
  const logDir = path.join(tmp, 'logs');
  fs.mkdirSync(logDir, { recursive: true });
  fs.writeFileSync(path.join(logDir, 'devtunnel-login.log'), 'old code OLD-CODE\n');
  fs.writeFileSync(path.join(logDir, 'devtunnel-login.err'), 'old error\n');

  let notifyEmitted;
  const emitted = new Promise((resolve) => { notifyEmitted = resolve; });
  const spawn = (file) => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.pid = file === 'devtunnel' ? 98767 : 98768;
    if (file === 'devtunnel') {
      process.nextTick(() => {
        child.stdout.emit('data', 'Browse to https://github.com/login/device and enter the code: NEWCODE1\n');
        child.stderr.emit('data', 'Verification code expired before contacting the server\n');
        notifyEmitted();
      });
    }
    return child;
  };

  startMicrosoftDevTunnelLogin({ device_code: true }, {
    configDir: tmp,
    platform: 'darwin',
    spawn,
  });

  // The stub's data events run production onData synchronously, which writes the state file (:160).
  await emitted;
  const state = loadLoginProcessState({ configDir: tmp });
  assert.equal(state.device_code, 'NEWCODE1');
  assert.equal(state.error_code, 'device_code_expired');
  assert.match(state.error, /code expired/i);
  assert.doesNotMatch(fs.readFileSync(path.join(logDir, 'devtunnel-login.log'), 'utf8'), /OLD-CODE/);
  assert.doesNotMatch(fs.readFileSync(path.join(logDir, 'devtunnel-login.err'), 'utf8'), /old error/);
});

test('sanitizeRequestPath redacts pairing and token query parameters', () => {
  assert.equal(
    sanitizeRequestPath('/m/claim?claim=claim_123&secret=secret_123&ok=1&token=abc'),
    '/m/claim?claim=%5Bredacted%5D&secret=%5Bredacted%5D&ok=1&token=%5Bredacted%5D'
  );
});

test('recordMicrosoftDevTunnelTraffic recognizes forwarded local tunnel hosts', () => {
  clearMicrosoftDevTunnelTraffic();
  const req = {
    method: 'POST',
    url: '/api/remote/messages?secret=claim_123',
    headers: {
      host: 'localhost:3456',
      'x-forwarded-host': 'example7-3456.use.devtunnels.ms',
      'x-forwarded-proto': 'https',
      'user-agent': 'Mobile Safari',
    },
    socket: { remoteAddress: '127.0.0.1', encrypted: false },
  };
  const res = new EventEmitter();
  res.statusCode = 403;
  recordMicrosoftDevTunnelTraffic(req, res);
  res.emit('finish');

  const traffic = getTrafficInspection();
  assert.equal(traffic.entries_total, 1);
  assert.equal(traffic.entries[0].host, 'example7-3456.use.devtunnels.ms');
  assert.equal(traffic.entries[0].path, '/api/remote/messages?secret=%5Bredacted%5D');
  clearMicrosoftDevTunnelTraffic();
});

// The probe cadence is exported so connection-health can reuse a persisted probe
// that is still fresh instead of issuing its own on every health recompute.
test('PUBLIC_PROBE_INTERVAL_MS is exported as the 5 minute probe cadence', () => {
  assert.equal(PUBLIC_PROBE_INTERVAL_MS, 5 * 60 * 1000);
  assert.equal(PUBLIC_PROBE_INTERVAL_MS, 300000);
});

// The watchdog persists its public probe in managed-tunnel.json (annotateWatchdogState);
// detection must surface it on managed_tunnel — like edge_block / vendor_meter — or health can never
// reuse it and re-probes on every recompute (the lead found the reuse branch dead without this).
test('detectManagedMicrosoftDevTunnel surfaces the persisted public_probe (and null when absent)', async () => {
  const tmp = fs.mkdtempSync(path.join(tempRoot, 'ctm-devtunnel-public-probe-roundtrip-'));
  const execFile = async () => ({ stdout: '', stderr: '' });
  writeManagedTunnelState(tmp, { pid: 0 });
  const bare = await detectManagedMicrosoftDevTunnel({ configDir: tmp, port: 3456, execFile });
  assert.equal(bare.configured, true);
  assert.equal(bare.public_probe, null);
  const checkedAt = '2026-10-19T12:00:00.000Z';
  writeManagedTunnelState(tmp, { pid: 0, public_probe: { checked: true, checked_at: checkedAt, status: 200, ctm_reachable: true } });
  const withProbe = await detectManagedMicrosoftDevTunnel({ configDir: tmp, port: 3456, execFile });
  assert.deepEqual(withProbe.public_probe, { checked: true, checked_at: checkedAt, status: 200, ctm_reachable: true });
});

test('probeMicrosoftDevTunnelPublicAccess diagnoses private tunnel auth gate', async () => {
  const probe = await probeMicrosoftDevTunnelPublicAccess(
    { mobile_url: 'https://ctmtest-3456.use.devtunnels.ms/m/claim?claim=secret' },
    {
      fetch: async (url, options) => {
        assert.equal(url, 'https://ctmtest-3456.use.devtunnels.ms/m/manifest.json');
        assert.equal(options.headers['X-Tunnel-Skip-AntiPhishing-Page'], '1');
        // CTM probing its OWN tunnel is self-inflicted egress — the ledger files any
        // request carrying this header under the `self-probe` class (lib/tunnel-egress-ledger.js).
        assert.equal(options.headers['X-CTM-Self-Probe'], '1');
        return {
          status: 401,
          statusText: 'Unauthorized',
          headers: { get: (name) => name === 'www-authenticate' ? 'tunnel' : '' },
          body: { cancel() {} },
        };
      },
    }
  );

  assert.equal(probe.checked, true);
  assert.equal(probe.diagnosis, 'tunnel_auth_required');
  assert.equal(probe.blocked_by_tunnel_auth, true);
  assert.equal(probe.ctm_reachable, false);
  assert.equal(probe.url, 'https://ctmtest-3456.use.devtunnels.ms/m/manifest.json');
});

test('probeMicrosoftDevTunnelPublicAccess diagnoses tunnel auth redirect', async () => {
  const probe = await probeMicrosoftDevTunnelPublicAccess(
    { mobile_url: 'https://ctmtest-3456.use.devtunnels.ms/m/' },
    {
      fetch: async (url, options) => {
        assert.equal(url, 'https://ctmtest-3456.use.devtunnels.ms/m/manifest.json');
        // Every self-probe carries the ledger's self-probe class marker.
        assert.equal(options.headers['X-CTM-Self-Probe'], '1');
        return ({
          status: 302,
          statusText: 'Found',
          headers: {
            get: (name) => name === 'location'
              ? 'https://global.rel.tunnels.api.visualstudio.com/auth/github?rd=%2Fm%2F'
              : '',
          },
        });
      },
    }
  );

  assert.equal(probe.diagnosis, 'tunnel_auth_required');
  assert.equal(probe.blocked_by_tunnel_auth, true);
  assert.equal(probe.ctm_reachable, false);
  assert.equal(probe.location, 'https://global.rel.tunnels.api.visualstudio.com/auth/github');
});

test('probeMicrosoftDevTunnelPublicAccess recognizes CTM reachability', async () => {
  const probe = await probeMicrosoftDevTunnelPublicAccess(
    { managed_tunnel: { origin: 'https://ctmtest-3456.use.devtunnels.ms' } },
    {
      fetch: async () => ({
        status: 200,
        statusText: 'OK',
        headers: { get: () => '' },
      }),
    }
  );

  assert.equal(probe.diagnosis, 'ctm_reachable');
  assert.equal(probe.blocked_by_tunnel_auth, false);
  assert.equal(probe.ctm_reachable, true);
});

test('probeMicrosoftDevTunnelPublicAccess refuses non-devtunnels URLs', async () => {
  let called = false;
  const probe = await probeMicrosoftDevTunnelPublicAccess(
    { mobile_url: 'http://169.254.169.254/latest/meta-data' },
    {
      fetch: async () => {
        called = true;
        throw new Error('should not fetch');
      },
    }
  );

  assert.equal(probe.diagnosis, 'not_configured');
  assert.equal(probe.checked, false);
  assert.equal(called, false);
});

test('probeWithRetries recovers from a transient failure without exhausting retries', async () => {
  // A still-alive host briefly unreachable (e.g. just after wake) self-heals on the SAME url.
  // The retrying probe must keep trying and report reachable — so the caller does NOT force-restart
  // (which would roll the relay cluster and change the phone URL).
  let calls = 0;
  const probe = await probeMicrosoftDevTunnelPublicAccessWithRetries(
    { managed_tunnel: { origin: 'https://ctmtest-3456.use.devtunnels.ms' } },
    {
      probeRetries: 4,
      probeRetryDelayMs: 0,
      fetch: async () => {
        calls += 1;
        if (calls < 3) throw new Error('network down'); // transient
        return { status: 200, statusText: 'OK', headers: { get: () => '' } };
      },
    }
  );

  assert.equal(probe.ctm_reachable, true, 'eventually reachable');
  assert.equal(probe.probe_attempts, 3, 'stopped as soon as it succeeded');
  assert.equal(calls, 3, 'did not keep probing after success');
});

test('probeWithRetries exhausts retries when the host is genuinely unreachable', async () => {
  let calls = 0;
  const probe = await probeMicrosoftDevTunnelPublicAccessWithRetries(
    { managed_tunnel: { origin: 'https://ctmtest-3456.use.devtunnels.ms' } },
    {
      probeRetries: 3,
      probeRetryDelayMs: 0,
      fetch: async () => { calls += 1; throw new Error('network down'); },
    }
  );

  assert.equal(probe.ctm_reachable, false, 'still unreachable → caller will restart');
  assert.equal(probe.probe_attempts, 3, 'tried the full retry budget');
  assert.equal(calls, 3);
});

test('probeWithRetries returns immediately on a genuine auth gate (no retries)', async () => {
  let calls = 0;
  const probe = await probeMicrosoftDevTunnelPublicAccessWithRetries(
    { managed_tunnel: { origin: 'https://ctmtest-3456.use.devtunnels.ms' } },
    {
      probeRetries: 5,
      probeRetryDelayMs: 0,
      // 401 with a tunnel auth challenge → blocked_by_tunnel_auth, conclusive.
      fetch: async () => {
        calls += 1;
        return {
          status: 401,
          statusText: 'Unauthorized',
          headers: { get: (name) => (name === 'www-authenticate' ? 'tunnel' : '') },
          body: { cancel() {} },
        };
      },
    }
  );

  assert.equal(probe.blocked_by_tunnel_auth, true);
  assert.equal(probe.probe_attempts, 1, 'auth gate is conclusive — no point retrying');
  assert.equal(calls, 1);
});

test('detectMicrosoftDevTunnelSetup reports missing CLI without throwing', async () => {
  const status = await detectMicrosoftDevTunnelSetup({
    execFile: async () => {
      const err = new Error('missing');
      err.code = 'ENOENT';
      throw err;
    },
  });
  assert.equal(status.installed, false);
  assert.equal(status.available, false);
  assert.equal(status.error_code, 'devtunnel_cli_missing');
});

test('resolveMicrosoftTunnelAccessMode defaults to app-gated and only honors deliberate private', () => {
  const {
    resolveMicrosoftTunnelAccessMode,
    microsoftTunnelPrivateAccessForced,
  } = require('../lib/microsoft-dev-tunnel-setup');
  // Default + anonymous requests stay app-gated (the only PWA-compatible mode).
  assert.equal(resolveMicrosoftTunnelAccessMode({}), 'ctm_authenticated');
  assert.equal(resolveMicrosoftTunnelAccessMode({ access_mode: 'ctm_authenticated' }), 'ctm_authenticated');
  assert.equal(resolveMicrosoftTunnelAccessMode({ access_mode: 'anonymous' }), 'ctm_authenticated');
  // A fresh, explicit private selection (the deliberate opt-in) is honored.
  assert.equal(resolveMicrosoftTunnelAccessMode({ access_mode: 'private_microsoft' }), 'private_microsoft');
  // A private value arriving ONLY from restored/persisted state is treated as
  // stale and migrated back to app-gated so the phone keeps working on restart.
  assert.equal(resolveMicrosoftTunnelAccessMode({}, { accessMode: 'private_microsoft' }), 'ctm_authenticated');
  // ...unless private is explicitly opted in via the option flag.
  assert.equal(microsoftTunnelPrivateAccessForced({}), false);
  assert.equal(microsoftTunnelPrivateAccessForced({ allowPrivateAccess: true }), true);
  assert.equal(
    resolveMicrosoftTunnelAccessMode({}, { accessMode: 'private_microsoft', allowPrivateAccess: true }),
    'private_microsoft',
  );
});

test('resolveMicrosoftTunnelAccessMode honors the env opt-in for private access', () => {
  const { resolveMicrosoftTunnelAccessMode } = require('../lib/microsoft-dev-tunnel-setup');
  const prev = process.env.CTM_MS_TUNNEL_ACCESS_MODE;
  try {
    process.env.CTM_MS_TUNNEL_ACCESS_MODE = 'private';
    assert.equal(resolveMicrosoftTunnelAccessMode({}), 'private_microsoft');
    process.env.CTM_MS_TUNNEL_ACCESS_MODE = '';
    assert.equal(resolveMicrosoftTunnelAccessMode({}), 'ctm_authenticated');
    // A non-private env value never forces private over migrated stale state.
    process.env.CTM_MS_TUNNEL_ACCESS_MODE = 'ctm_authenticated';
    assert.equal(resolveMicrosoftTunnelAccessMode({}, { accessMode: 'private_microsoft' }), 'ctm_authenticated');
  } finally {
    if (prev === undefined) delete process.env.CTM_MS_TUNNEL_ACCESS_MODE;
    else process.env.CTM_MS_TUNNEL_ACCESS_MODE = prev;
  }
});

test('applyMicrosoftDevTunnelSetup keeps app-gated access and preserves the anonymous connect ACE', async () => {
  const tmp = fs.mkdtempSync(path.join(tempRoot, 'ctm-devtunnel-keep-appgated-test-'));
  const setupDir = path.join(tmp, 'microsoft-dev-tunnel');
  fs.mkdirSync(setupDir, { recursive: true });
  const fresh = new Date().toISOString();
  fs.writeFileSync(path.join(setupDir, 'managed-tunnel.json'), JSON.stringify({
    version: 1,
    pid: process.pid,
    tunnel_id: 'ctm-keepappgated123',
    desired_running: true,
    access_mode: 'ctm_authenticated',
    access: { mode: 'ctm_authenticated', anonymous_connect: true, renewed_at: fresh },
    origin: 'https://keepappgated123-3456.usw2.devtunnels.ms',
    mobile_url: 'https://keepappgated123-3456.usw2.devtunnels.ms/m/',
    started_at: fresh,
    last_access_renewed_at: fresh,
    last_tunnel_renewed_at: fresh,
  }));
  const calls = [];
  const execFile = async (file, args) => {
    calls.push([file, args]);
    if (args[0] === '--version') return { stdout: 'devtunnel 1.0.0\n', stderr: '' };
    if (args[0] === 'user' && args[1] === 'show') return { stdout: 'Logged in as owner@example.com\n', stderr: '' };
    if (file === 'ps') return { stdout: 'devtunnel host ctm-keepappgated123 --host-header unchanged --origin-header unchanged\n', stderr: '' };
    if (args[0] === 'access' && args[1] === 'list') return { stdout: '{"accessControlEntries":[{"subjects":["anonymous"],"scopes":["connect"],"accessType":"allow"}]}\n', stderr: '' };
    return { stdout: '', stderr: '' };
  };

  // An explicit ctm_authenticated (app-gated) request keeps the existing anonymous
  // connect ACE so the phone PWA/WebSocket stays reachable — no reset, no recreate.
  const result = await applyMicrosoftDevTunnelSetup({ access_mode: 'ctm_authenticated' }, {
    configDir: tmp,
    port: 3456,
    execFile,
    spawn: () => { throw new Error('running host should be reused'); },
  });

  assert.equal(result.ok, true);
  assert.equal(result.managed_tunnel.access.mode, 'ctm_authenticated');
  assert.equal(result.managed_tunnel.access.anonymous_connect, true);
  assert.equal(calls.some(([, args]) => args.join(' ') === 'access reset ctm-keepappgated123 -p 3456 -j'), false);
  assert.equal(calls.some(([, args]) => args[0] === 'access' && args[1] === 'create'), false);
  const state = loadManagedTunnelState({ configDir: tmp });
  assert.equal(state.access.mode, 'ctm_authenticated');
});

test('applyMicrosoftDevTunnelSetup migrates stale persisted private access back to app-gated', async () => {
  const tmp = fs.mkdtempSync(path.join(tempRoot, 'ctm-devtunnel-migrate-stale-private-test-'));
  const setupDir = path.join(tmp, 'microsoft-dev-tunnel');
  fs.mkdirSync(setupDir, { recursive: true });
  // Stale state left over from the retired private-by-default policy.
  fs.writeFileSync(path.join(setupDir, 'managed-tunnel.json'), JSON.stringify({
    version: 1,
    pid: process.pid,
    tunnel_id: 'ctm-stalepriv123',
    desired_running: true,
    access_mode: 'private_microsoft',
    access: { mode: 'private_microsoft', anonymous_connect: false },
    origin: 'https://stalepriv123-3456.usw2.devtunnels.ms',
    mobile_url: 'https://stalepriv123-3456.usw2.devtunnels.ms/m/',
    started_at: new Date().toISOString(),
  }));
  const calls = [];
  const execFile = async (file, args) => {
    calls.push([file, args]);
    if (args[0] === '--version') return { stdout: 'devtunnel 1.0.0\n', stderr: '' };
    if (args[0] === 'user' && args[1] === 'show') return { stdout: 'Logged in as owner@example.com\n', stderr: '' };
    if (file === 'ps') return { stdout: 'devtunnel host ctm-stalepriv123 --host-header unchanged --origin-header unchanged\n', stderr: '' };
    if (args[0] === 'access' && args[1] === 'list') return { stdout: '{"accessControlEntries":[]}\n', stderr: '' };
    if (args[0] === 'access' && args[1] === 'create') return { stdout: '{}\n', stderr: '' };
    return { stdout: '', stderr: '' };
  };

  // No explicit input/opt-in: the persisted private mode is stale and must migrate
  // back to app-gated, recreating the anonymous connect ACE for the phone.
  const result = await applyMicrosoftDevTunnelSetup({}, {
    configDir: tmp,
    port: 3456,
    execFile,
    spawn: () => { throw new Error('running host should be reused'); },
  });

  assert.equal(result.ok, true);
  assert.equal(result.managed_tunnel.access.mode, 'ctm_authenticated');
  assert.equal(calls.some(([, args]) => args[0] === 'access' && args[1] === 'create'), true);
  assert.equal(calls.some(([, args]) => args[0] === 'access' && args[1] === 'reset'), false);
});

test('applyMicrosoftDevTunnelSetup still exposes the tunnel when access configuration fails', async () => {
  const tmp = fs.mkdtempSync(path.join(tempRoot, 'ctm-devtunnel-access-faultisolate-test-'));
  const calls = [];
  const execFile = async (file, args) => {
    calls.push([file, args]);
    if (args[0] === '--version') return { stdout: 'devtunnel 1.0.0\n', stderr: '' };
    if (args[0] === 'user' && args[1] === 'show') return { stdout: 'Logged in as owner@example.com\n', stderr: '' };
    if (args[0] === 'access' && args[1] === 'list') return { stdout: '{"accessControlEntries":[]}\n', stderr: '' };
    if (args[0] === 'access' && args[1] === 'create') {
      const err = new Error('devtunnel access create failed: service unavailable');
      err.stderr = 'service unavailable';
      throw err;
    }
    return { stdout: '', stderr: '' };
  };
  const spawn = (file, args) => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.pid = 44556;
    process.nextTick(() => {
      child.stdout.emit('data', 'Hosting port 3456 at https://faultiso-3456.usw2.devtunnels.ms/ and inspect it at https://faultiso-3456-inspect.usw2.devtunnels.ms/\n');
    });
    calls.push([file, args]);
    return child;
  };

  const result = await applyMicrosoftDevTunnelSetup({}, {
    configDir: tmp,
    port: 3456,
    execFile,
    spawn,
  });

  // A failed `access create` must NOT abort hosting — CTM's app-layer auth still
  // gates every request. The tunnel comes up and the access error is surfaced.
  assert.equal(result.ok, true);
  assert.equal(result.origin, 'https://faultiso-3456.usw2.devtunnels.ms');
  assert.ok(calls.some(([, args]) => args[0] === 'host'));
  assert.ok(result.managed_tunnel.access.error);
  clearMicrosoftDevTunnelTraffic();
});

test('detectMicrosoftDevTunnelSetup reports an anonymous connect ACE as healthy app-gated access', async () => {
  const tmp = fs.mkdtempSync(path.join(tempRoot, 'ctm-devtunnel-drift-test-'));
  const setupDir = path.join(tmp, 'microsoft-dev-tunnel');
  fs.mkdirSync(setupDir, { recursive: true });
  fs.writeFileSync(path.join(setupDir, 'managed-tunnel.json'), JSON.stringify({
    version: 1,
    pid: process.pid,
    tunnel_id: 'ctm-staleanon123',
    desired_running: true,
    origin: 'https://staleanon123-3456.usw2.devtunnels.ms',
    mobile_url: 'https://staleanon123-3456.usw2.devtunnels.ms/m/',
  }));
  const calls = [];
  const execFile = async (file, args) => {
    calls.push([file, args]);
    if (args[0] === '--version') return { stdout: 'devtunnel 1.0.0\n', stderr: '' };
    if (args[0] === 'user' && args[1] === 'show') return { stdout: 'Logged in as owner@example.com\n', stderr: '' };
    if (file === 'ps') return { stdout: 'devtunnel host ctm-staleanon123 --host-header unchanged --origin-header unchanged\n', stderr: '' };
    if (args[0] === 'access' && args[1] === 'list') {
      return { stdout: '{"accessControlEntries":[{"subjects":["anonymous"],"scopes":["connect"],"accessType":"allow"}]}\n', stderr: '' };
    }
    return { stdout: '', stderr: '' };
  };

  const status = await detectMicrosoftDevTunnelSetup({ configDir: tmp, port: 3456, execFile });

  // Under the app-gated default an anonymous connect ACE is the expected, healthy
  // state — not stale — so nothing flags it for a private reset.
  assert.equal(status.managed_tunnel.access.mode, 'ctm_authenticated');
  assert.equal(status.managed_tunnel.access.anonymous_connect, true);
  assert.equal(status.managed_tunnel.access.stale_anonymous_access, false);
  assert.equal(status.managed_tunnel.access.needs_private_reset, false);
  assert.equal(calls.some(([, args]) => args.join(' ') === 'access reset ctm-staleanon123 -p 3456 -j'), false);
});

test('resetMicrosoftDevTunnelPrivateAccess removes stale anonymous access and refreshes setup', async () => {
  const tmp = fs.mkdtempSync(path.join(tempRoot, 'ctm-devtunnel-reset-private-test-'));
  const setupDir = path.join(tmp, 'microsoft-dev-tunnel');
  fs.mkdirSync(setupDir, { recursive: true });
  fs.writeFileSync(path.join(setupDir, 'managed-tunnel.json'), JSON.stringify({
    version: 1,
    pid: process.pid,
    tunnel_id: 'ctm-resetanon123',
    desired_running: true,
    origin: 'https://resetanon123-3456.usw2.devtunnels.ms',
    mobile_url: 'https://resetanon123-3456.usw2.devtunnels.ms/m/',
  }));
  const calls = [];
  let resetCalled = false;
  const execFile = async (file, args) => {
    calls.push([file, args]);
    if (args[0] === '--version') return { stdout: 'devtunnel 1.0.0\n', stderr: '' };
    if (args[0] === 'user' && args[1] === 'show') return { stdout: 'Logged in as owner@example.com\n', stderr: '' };
    if (file === 'ps') return { stdout: 'devtunnel host ctm-resetanon123 --host-header unchanged --origin-header unchanged\n', stderr: '' };
    if (args[0] === 'access' && args[1] === 'list') {
      return resetCalled
        ? { stdout: '{"accessControlEntries":[]}\n', stderr: '' }
        : { stdout: '{"accessControlEntries":[{"subjects":["anonymous"],"scopes":["connect"],"accessType":"allow"}]}\n', stderr: '' };
    }
    if (args[0] === 'access' && args[1] === 'reset') {
      resetCalled = true;
      return { stdout: '{}\n', stderr: '' };
    }
    return { stdout: '', stderr: '' };
  };

  const result = await resetMicrosoftDevTunnelPrivateAccess({ tunnel_id: 'ctm-resetanon123' }, {
    configDir: tmp,
    port: 3456,
    execFile,
  });

  assert.equal(result.ok, true);
  assert.equal(result.access.mode, 'private_microsoft');
  assert.equal(result.access.anonymous_connect, false);
  assert.equal(result.setup.managed_tunnel.access.needs_private_reset, false);
  assert.ok(calls.some(([, args]) => args.join(' ') === 'access reset ctm-resetanon123 -p 3456 -j'));
  const state = loadManagedTunnelState({ configDir: tmp });
  assert.equal(state.access.mode, 'private_microsoft');
  assert.equal(state.access.needs_private_reset, false);
});

test('installMicrosoftDevTunnelCli installs via Homebrew and re-detects the CLI', async () => {
  let installed = false;
  const calls = [];
  const execFile = async (file, args) => {
    calls.push([file, args]);
    if (file === 'brew') {
      installed = true;
      return { stdout: 'installed\n', stderr: '' };
    }
    if (file === 'devtunnel' && args[0] === '--version') {
      if (!installed) {
        const err = new Error('missing');
        err.code = 'ENOENT';
        throw err;
      }
      return { stdout: 'devtunnel 1.0.0\n', stderr: '' };
    }
    if (file === 'devtunnel' && args[0] === 'user' && args[1] === 'show') {
      return { stdout: 'not logged in\n', stderr: '' };
    }
    return { stdout: '', stderr: '' };
  };

  const result = await installMicrosoftDevTunnelCli({ execFile, platform: 'darwin' });

  assert.equal(result.ok, true);
  assert.equal(result.installed, true);
  assert.ok(calls.some(([file, args]) => file === 'brew' && args.join(' ') === 'install --cask devtunnel'));
});

test('installMicrosoftDevTunnelCli reports unsupported automatic install platforms', async () => {
  const result = await installMicrosoftDevTunnelCli({
    platform: 'win32',
    execFile: async () => {
      const err = new Error('missing');
      err.code = 'ENOENT';
      throw err;
    },
  });

  assert.equal(result.ok, false);
  assert.equal(result.error_code, 'devtunnel_install_unsupported');
});

test('installMicrosoftDevTunnelCli reports unsupported Linux architectures', async () => {
  const result = await installMicrosoftDevTunnelCli({
    platform: 'linux',
    arch: 'ia32',
    execFile: async () => {
      const err = new Error('missing');
      err.code = 'ENOENT';
      throw err;
    },
  });

  assert.equal(result.ok, false);
  assert.equal(result.error_code, 'devtunnel_install_unsupported');
});

test('installMicrosoftDevTunnelCli installs via the aka.ms script on Linux (arm64)', async () => {
  let installed = false;
  const calls = [];
  const execFile = async (file, args) => {
    calls.push([file, args]);
    if (file === 'bash') {
      installed = true;
      return { stdout: '', stderr: '' };
    }
    if (file === 'devtunnel' && args[0] === '--version') {
      if (!installed) {
        const err = new Error('missing');
        err.code = 'ENOENT';
        throw err;
      }
      return { stdout: 'devtunnel 1.0.1972\n', stderr: '' };
    }
    if (file === 'devtunnel' && args[0] === 'user' && args[1] === 'show') {
      return { stdout: 'not logged in\n', stderr: '' };
    }
    return { stdout: '', stderr: '' };
  };

  const result = await installMicrosoftDevTunnelCli({ execFile, platform: 'linux', arch: 'arm64' });

  assert.equal(result.ok, true);
  assert.equal(result.installed, true);
  assert.ok(calls.some(([file, args]) => file === 'bash' && args[0] === '-c' && /aka\.ms\/DevTunnelCliInstall/.test(args[1])));
});

test('installMicrosoftDevTunnelCli reports install failures on Linux distinctly from "unsupported"', async () => {
  const result = await installMicrosoftDevTunnelCli({
    platform: 'linux',
    arch: 'x64',
    execFile: async (file, args) => {
      if (file === 'devtunnel' && (args[0] === '--version' || (args[0] === 'user' && args[1] === 'show'))) {
        const err = new Error('missing');
        err.code = 'ENOENT';
        throw err;
      }
      if (file === 'bash') throw new Error('network unreachable');
      return { stdout: '', stderr: '' };
    },
  });

  assert.equal(result.ok, false);
  assert.equal(result.error_code, 'devtunnel_install_failed');
  assert.notEqual(result.error_code, 'devtunnel_install_unsupported');
});

test('applyMicrosoftDevTunnelSetup creates a persistent tunnel and captures host URL', async () => {
  const tmp = fs.mkdtempSync(path.join(tempRoot, 'ctm-devtunnel-test-'));
  const calls = [];
  const execFile = async (file, args) => {
    calls.push([file, args]);
    if (args[0] === '--version') return { stdout: 'devtunnel 1.0.0\n', stderr: '' };
    if (args[0] === 'user' && args[1] === 'show') return { stdout: 'Logged in as owner@example.com\n', stderr: '' };
    return { stdout: '', stderr: '' };
  };
  const spawn = (file, args) => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.pid = 43210;
    process.nextTick(() => {
      child.stdout.emit('data', 'Hosting port 3456 at https://abc123-3456.usw2.devtunnels.ms/ and inspect it at https://abc123-3456-inspect.usw2.devtunnels.ms/\n');
    });
    calls.push([file, args]);
    return child;
  };

  const result = await applyMicrosoftDevTunnelSetup({}, {
    configDir: tmp,
    port: 3456,
    execFile,
    spawn,
  });

  assert.equal(result.ok, true);
  assert.equal(result.origin, 'https://abc123-3456.usw2.devtunnels.ms');
  assert.equal(result.mobile_url, 'https://abc123-3456.usw2.devtunnels.ms/m/');
  assert.equal(result.inspect_url, 'https://abc123-3456-inspect.usw2.devtunnels.ms/');
  assert.ok(calls.some(([, args]) => args[0] === 'create'));
  assert.ok(calls.some(([, args]) => args[0] === 'port' && args[1] === 'create'));
  assert.ok(calls.some(([, args]) => args.join(' ') === `access list ${result.tunnel_id} -p 3456 -j`));
  // App-gated default on a fresh tunnel creates the anonymous connect ACE so the
  // phone PWA/WebSocket can reach CTM (CTM's own auth is the gate).
  assert.equal(calls.some(([, args]) => args[0] === 'access' && args[1] === 'create'), true);
  assert.equal(result.managed_tunnel.access.mode, 'ctm_authenticated');
  assert.equal(result.managed_tunnel.access.anonymous_connect, true);
  assert.equal(result.managed_tunnel.access.needs_private_reset, false);
  assert.ok(calls.some(([, args]) => args[0] === 'host'
    && args.includes('--host-header')
    && args.includes('--origin-header')
    && args.filter((arg) => arg === 'unchanged').length === 2));
  const state = loadManagedTunnelState({ configDir: tmp });
  assert.equal(state.tunnel_expiration, '30d');
  assert.equal(state.access_expiration, '30d');
  assert.ok(state.last_tunnel_renewed_at);
  assert.ok(state.last_access_renewed_at);
  assert.ok(state.next_tunnel_renewal_at);
  assert.ok(state.next_access_renewal_at);
  clearMicrosoftDevTunnelTraffic();
});

test('applyMicrosoftDevTunnelSetup falls back when header passthrough crashes the devtunnel CLI', async () => {
  const tmp = fs.mkdtempSync(path.join(tempRoot, 'ctm-devtunnel-header-fallback-test-'));
  const calls = [];
  const kills = [];
  let spawnCount = 0;
  const execFile = async (file, args) => {
    calls.push([file, args]);
    if (args[0] === '--version') return { stdout: 'devtunnel 1.0.0\n', stderr: '' };
    if (args[0] === 'user' && args[1] === 'show') return { stdout: 'Logged in as owner@example.com\n', stderr: '' };
    return { stdout: '', stderr: '' };
  };
  const spawn = (file, args) => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.pid = 47000 + spawnCount;
    spawnCount += 1;
    calls.push([file, args]);
    if (args.includes('--host-header')) {
      process.nextTick(() => {
        child.stderr.emit('data', 'An item with the same key has already been added. Key: host\n');
        child.emit('exit', 1);
      });
    } else {
      process.nextTick(() => {
        child.stdout.emit('data', 'Connect via browser: https://fallback123-3456.usw2.devtunnels.ms\n');
      });
    }
    return child;
  };

  const result = await applyMicrosoftDevTunnelSetup({}, {
    configDir: tmp,
    port: 3456,
    execFile,
    spawn,
    kill: (pid, signal) => kills.push([pid, signal]),
  });

  assert.equal(result.ok, true);
  assert.equal(result.origin, 'https://fallback123-3456.usw2.devtunnels.ms');
  assert.equal(result.managed_tunnel.host_header_mode, 'default');
  assert.equal(result.managed_tunnel.header_passthrough, false);
  assert.equal(result.managed_tunnel.header_passthrough_fallback, true);
  assert.match(result.managed_tunnel.header_passthrough_fallback_reason, /same key/i);
  assert.ok(calls.some(([, args]) => args.includes('--host-header')));
  assert.ok(calls.some(([, args]) => args[0] === 'host'
    && args[1] === result.tunnel_id
    && !args.includes('--host-header')));
  assert.deepEqual(kills, [[-47000, 'SIGTERM']]);
  const state = loadManagedTunnelState({ configDir: tmp });
  assert.equal(state.host_header_mode, 'default');
  assert.equal(state.header_passthrough_fallback, true);
});

test('applyMicrosoftDevTunnelSetup replaces an old host that rewrites browser headers', async () => {
  const tmp = fs.mkdtempSync(path.join(tempRoot, 'ctm-devtunnel-header-restart-test-'));
  const setupDir = path.join(tmp, 'microsoft-dev-tunnel');
  fs.mkdirSync(setupDir, { recursive: true });
  fs.writeFileSync(path.join(setupDir, 'managed-tunnel.json'), JSON.stringify({
    version: 1,
    pid: process.pid,
    tunnel_id: 'ctm-oldheader123',
    desired_running: true,
    origin: 'https://oldheader123-3456.usw2.devtunnels.ms',
    mobile_url: 'https://oldheader123-3456.usw2.devtunnels.ms/m/',
    started_at: new Date().toISOString(),
  }));
  const kills = [];
  const calls = [];
  const execFile = async (file, args) => {
    calls.push([file, args]);
    if (args[0] === '--version') return { stdout: 'devtunnel 1.0.0\n', stderr: '' };
    if (args[0] === 'user' && args[1] === 'show') return { stdout: 'Logged in as owner@example.com\n', stderr: '' };
    if (file === 'pgrep') throw Object.assign(new Error('pgrep: no process matched'), { code: 1, stdout: '' });
    if (file === 'ps') return { stdout: 'devtunnel host ctm-oldheader123\n', stderr: '' };
    return { stdout: '', stderr: '' };
  };
  const spawn = (file, args) => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.pid = 44556;
    calls.push([file, args]);
    process.nextTick(() => {
      child.stdout.emit('data', 'Connect via browser: https://oldheader123-3456.usw2.devtunnels.ms\n');
    });
    return child;
  };

  const result = await applyMicrosoftDevTunnelSetup({}, {
    configDir: tmp,
    port: 3456,
    execFile,
    spawn,
    kill: (pid, signal) => kills.push([pid, signal]),
  });

  assert.equal(result.ok, true);
  assert.deepEqual(kills, [[-process.pid, 'SIGTERM']]);
  assert.ok(calls.some(([, args]) => args[0] === 'host'
    && args.includes('--host-header')
    && args.includes('--origin-header')));
});

test('applyMicrosoftDevTunnelSetup preserves CTM-authenticated access when reusing running host (anonymous opt-in)', async () => {
  const tmp = fs.mkdtempSync(path.join(tempRoot, 'ctm-devtunnel-reuse-access-test-'));
  const setupDir = path.join(tmp, 'microsoft-dev-tunnel');
  fs.mkdirSync(setupDir, { recursive: true });
  const fresh = new Date().toISOString();
  fs.writeFileSync(path.join(setupDir, 'managed-tunnel.json'), JSON.stringify({
    version: 1,
    pid: process.pid,
    tunnel_id: 'ctm-reuseaccess123',
    desired_running: true,
    access_mode: 'ctm_authenticated',
    access: { mode: 'ctm_authenticated', anonymous_connect: true, renewed_at: fresh },
    origin: 'https://reuseaccess123-3456.usw2.devtunnels.ms',
    mobile_url: 'https://reuseaccess123-3456.usw2.devtunnels.ms/m/',
    started_at: fresh,
    last_access_renewed_at: fresh,
    last_tunnel_renewed_at: fresh,
  }));
  const calls = [];
  const execFile = async (file, args) => {
    calls.push([file, args]);
    if (args[0] === '--version') return { stdout: 'devtunnel 1.0.0\n', stderr: '' };
    if (args[0] === 'user' && args[1] === 'show') return { stdout: 'Logged in as owner@example.com\n', stderr: '' };
    if (file === 'ps') return { stdout: 'devtunnel host ctm-reuseaccess123 --host-header unchanged --origin-header unchanged\n', stderr: '' };
    if (args[0] === 'access' && args[1] === 'list') return { stdout: '{"accessControlEntries":[{"type":"Anonymous","scopes":["connect"]}]}\n', stderr: '' };
    return { stdout: '', stderr: '' };
  };
  const spawn = () => {
    throw new Error('running host should be reused');
  };

  const result = await applyMicrosoftDevTunnelSetup({ access_mode: 'ctm_authenticated' }, {
    configDir: tmp,
    port: 3456,
    allowAnonymousAccess: true,
    execFile,
    spawn,
  });

  assert.equal(result.ok, true);
  assert.equal(result.reused, true);
  assert.equal(result.managed_tunnel.access.mode, 'ctm_authenticated');
  assert.equal(result.managed_tunnel.access.anonymous_connect, true);
  assert.equal(result.managed_tunnel.access.already_configured, true);
  assert.equal(calls.some(([, args]) => args.join(' ') === 'access reset ctm-reuseaccess123 -p 3456 -j'), false);
  assert.equal(calls.some(([, args]) => args[0] === 'access' && args[1] === 'create'), false);
  const state = loadManagedTunnelState({ configDir: tmp });
  assert.equal(state.access.mode, 'ctm_authenticated');
  assert.equal(state.access.anonymous_connect, true);
});

test('applyMicrosoftDevTunnelSetup creates CTM-authenticated connect access when missing (anonymous opt-in)', async () => {
  const tmp = fs.mkdtempSync(path.join(tempRoot, 'ctm-devtunnel-ctm-access-test-'));
  const setupDir = path.join(tmp, 'microsoft-dev-tunnel');
  fs.mkdirSync(setupDir, { recursive: true });
  fs.writeFileSync(path.join(setupDir, 'managed-tunnel.json'), JSON.stringify({
    version: 1,
    pid: process.pid,
    tunnel_id: 'ctm-createaccess123',
    desired_running: true,
    origin: 'https://createaccess123-3456.usw2.devtunnels.ms',
    mobile_url: 'https://createaccess123-3456.usw2.devtunnels.ms/m/',
    started_at: new Date().toISOString(),
  }));
  const calls = [];
  const execFile = async (file, args) => {
    calls.push([file, args]);
    if (args[0] === '--version') return { stdout: 'devtunnel 1.0.0\n', stderr: '' };
    if (args[0] === 'user' && args[1] === 'show') return { stdout: 'Logged in as owner@example.com\n', stderr: '' };
    if (file === 'ps') return { stdout: 'devtunnel host ctm-createaccess123 --host-header unchanged --origin-header unchanged\n', stderr: '' };
    if (args[0] === 'access' && args[1] === 'list') return { stdout: '{"accessControlEntries":[]}\n', stderr: '' };
    if (args[0] === 'access' && args[1] === 'create') return { stdout: '{}\n', stderr: '' };
    return { stdout: '', stderr: '' };
  };

  const result = await applyMicrosoftDevTunnelSetup({ access_mode: 'ctm_authenticated' }, {
    configDir: tmp,
    port: 3456,
    allowAnonymousAccess: true,
    execFile,
    spawn: () => {
      throw new Error('running host should be reused');
    },
  });

  assert.equal(result.ok, true);
  assert.equal(result.managed_tunnel.access.mode, 'ctm_authenticated');
  assert.equal(result.managed_tunnel.access.created, true);
  assert.equal(calls.some(([, args]) => args.join(' ') === 'access create ctm-createaccess123 -p 3456 --anonymous --scopes connect -e 30d -j'), true);
  assert.equal(calls.some(([, args]) => args[0] === 'access' && args[1] === 'reset'), false);
});

test('applyMicrosoftDevTunnelSetup waits for delayed host URL output', async () => {
  const tmp = fs.mkdtempSync(path.join(tempRoot, 'ctm-devtunnel-delayed-test-'));
  const execFile = async (file, args) => {
    if (args[0] === '--version') return { stdout: 'devtunnel 1.0.0\n', stderr: '' };
    if (args[0] === 'user' && args[1] === 'show') return { stdout: 'Logged in as owner@example.com\n', stderr: '' };
    return { stdout: '', stderr: '' };
  };
  const spawn = () => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.pid = 43211;
    setTimeout(() => {
      child.stdout.emit('data', 'Connect via browser: https://slow123-3456.usw2.devtunnels.ms\nInspect network activity: https://slow123-3456-inspect.usw2.devtunnels.ms\n');
    }, 30);
    return child;
  };

  const result = await applyMicrosoftDevTunnelSetup({}, {
    configDir: tmp,
    port: 3456,
    execFile,
    spawn,
  });

  assert.equal(result.ok, true);
  assert.equal(result.origin, 'https://slow123-3456.usw2.devtunnels.ms');
  assert.equal(result.inspect_url, 'https://slow123-3456-inspect.usw2.devtunnels.ms/');
});

test('applyMicrosoftDevTunnelSetup terminates host process when URL never arrives', async (t) => {
  // The host-ready timer is the subject: the stub host never prints a URL, so only the
  // production default (HOST_READY_TIMEOUT_MS = 45 000, lib/microsoft-dev-tunnel-setup.js:38,1897)
  // can settle the wait. Drive it with a fake clock instead of shrinking it.
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let notifySpawn;
  const spawned = new Promise((resolve) => { notifySpawn = resolve; });
  const tmp = fs.mkdtempSync(path.join(tempRoot, 'ctm-devtunnel-timeout-test-'));
  const kills = [];
  const execFile = async (file, args) => {
    if (args[0] === '--version') return { stdout: 'devtunnel 1.0.0\n', stderr: '' };
    if (args[0] === 'user' && args[1] === 'show') return { stdout: 'Logged in as owner@example.com\n', stderr: '' };
    return { stdout: '', stderr: '' };
  };
  const spawn = () => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.pid = 43212;
    notifySpawn();
    return child;
  };

  const resultPromise = applyMicrosoftDevTunnelSetup({}, {
    configDir: tmp,
    port: 3456,
    execFile,
    spawn,
    kill: (pid, signal) => {
      kills.push([pid, signal]);
    },
  });
  // waitForHostReady arms its timer synchronously after spawn returns (:1965-1969).
  await spawned;
  t.mock.timers.tick(45_000);
  const result = await resultPromise;

  assert.equal(result.ok, false);
  assert.equal(result.error_code, 'devtunnel_start_failed');
  assert.match(result.error, /did not print a tunnel URL/i);
  assert.deepEqual(kills, [[-43212, 'SIGTERM']]);
});

test('detectMicrosoftDevTunnelSetup does not trust a stale pid for managed tunnel status', async () => {
  const tmp = fs.mkdtempSync(path.join(tempRoot, 'ctm-devtunnel-stale-pid-test-'));
  const setupDir = path.join(tmp, 'microsoft-dev-tunnel');
  fs.mkdirSync(setupDir, { recursive: true });
  fs.writeFileSync(path.join(setupDir, 'managed-tunnel.json'), JSON.stringify({
    version: 1,
    pid: process.pid,
    tunnel_id: 'ctm-stale123',
    desired_running: true,
    origin: 'https://stale123-3456.usw2.devtunnels.ms',
    mobile_url: 'https://stale123-3456.usw2.devtunnels.ms/m/',
    inspect_url: 'https://stale123-3456-inspect.usw2.devtunnels.ms/',
    started_at: new Date().toISOString(),
  }));
  const execFile = async (file, args) => {
    if (args[0] === '--version') return { stdout: 'devtunnel 1.0.0\n', stderr: '' };
    if (args[0] === 'user' && args[1] === 'show') return { stdout: 'Logged in as owner@example.com\n', stderr: '' };
    if (file === 'ps') return { stdout: 'node packages/ctm/server.js\n', stderr: '' };
    return { stdout: '', stderr: '' };
  };

  const result = await detectMicrosoftDevTunnelSetup({ configDir: tmp, port: 3456, execFile });

  assert.equal(result.managed_tunnel.configured, true);
  assert.equal(result.managed_tunnel.pid_running, true);
  assert.equal(result.managed_tunnel.running, false);
  assert.equal(result.managed_tunnel.stale_pid, true);
  assert.equal(result.managed_tunnel.desired_running, true);
});

test('restoreMicrosoftDevTunnelHost restarts desired tunnel when saved host is not running', async () => {
  const tmp = fs.mkdtempSync(path.join(tempRoot, 'ctm-devtunnel-restore-test-'));
  const setupDir = path.join(tmp, 'microsoft-dev-tunnel');
  fs.mkdirSync(setupDir, { recursive: true });
  fs.writeFileSync(path.join(setupDir, 'managed-tunnel.json'), JSON.stringify({
    version: 1,
    pid: 0,
    tunnel_id: 'ctm-restore123',
    desired_running: true,
    origin: 'https://restore123-3456.usw2.devtunnels.ms',
    mobile_url: 'https://restore123-3456.usw2.devtunnels.ms/m/',
    inspect_url: 'https://restore123-3456-inspect.usw2.devtunnels.ms/',
    started_at: new Date().toISOString(),
  }));
  const calls = [];
  const execFile = async (file, args) => {
    calls.push([file, args]);
    if (args[0] === 'user' && args[1] === 'show') return { stdout: 'Logged in as owner@example.com\n', stderr: '' };
    return { stdout: '', stderr: '' };
  };
  const spawn = () => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.pid = 45678;
    process.nextTick(() => {
      child.stdout.emit('data', 'Connect via browser: https://restore123-3456.usw2.devtunnels.ms\nInspect network activity: https://restore123-3456-inspect.usw2.devtunnels.ms\n');
    });
    return child;
  };

  const result = await restoreMicrosoftDevTunnelHost({
    configDir: tmp,
    port: 3456,
    execFile,
    spawn,
  });

  assert.equal(result.ok, true);
  assert.equal(result.restored, true);
  assert.equal(result.managed_tunnel.pid, 45678);
  assert.equal(result.managed_tunnel.origin, 'https://restore123-3456.usw2.devtunnels.ms');
  assert.ok(calls.some(([, args]) => args[0] === 'create' && args[1] === 'ctm-restore123'));
  const state = loadManagedTunnelState({ configDir: tmp });
  assert.equal(state.desired_running, true);
  assert.equal(state.pid, 45678);
});

test('apply rejects explicit ID changes and invalid nonblank IDs before any cold-start effects', async (t) => {
  for (const requested of ['ctm-different123', 'not a valid id', 123]) {
    const tmp = fs.mkdtempSync(path.join(tempRoot, 'ctm-devtunnel-origin-id-guard-'));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const origin = 'https://savedid123-3456.usw2.devtunnels.ms';
    const statePath = path.join(tmp, 'microsoft-dev-tunnel', 'managed-tunnel.json');
    const state = {
      version: 1, pid: null, tunnel_id: 'ctm-savedid123', desired_running: true,
      origin, mobile_url: `${origin}/m/`, inspect_url: 'https://savedid123-3456-inspect.usw2.devtunnels.ms/',
      host_header_mode: 'passthrough',
    };
    fs.mkdirSync(path.dirname(statePath), { recursive: true });
    fs.writeFileSync(statePath, JSON.stringify(state));
    const before = fs.readFileSync(statePath, 'utf8');
    const calls = [];
    const spawned = [];
    const kills = [];
    const result = await applyMicrosoftDevTunnelSetup({ tunnel_id: requested }, {
      configDir: tmp,
      execFile: async (file, args) => {
        calls.push([file, args]);
        if (args[0] === '--version') return { stdout: 'devtunnel 1.0.1886\n', stderr: '' };
        if (args[0] === 'user' && args[1] === 'show') return { stdout: 'Logged in as owner@example.com\n', stderr: '' };
        if (file === 'pgrep') throw Object.assign(new Error('pgrep: no process matched'), { code: 1, stdout: '' });
        return { stdout: '', stderr: '' };
      },
      spawn: (file, args) => {
        spawned.push(args);
        return pinFakeChild(51990 + spawned.length, (child) => child.stdout.emit('data', `Connect via browser: https://${args[1]}-3456.usw2.devtunnels.ms\n`));
      },
      kill: (pid, signal) => kills.push([pid, signal]),
    });
    assert.equal(result.ok, false, String(requested));
    assert.equal(result.error_code, 'devtunnel_origin_migration_required', String(requested));
    assert.match(result.error, /deliberate local migration/i);
    assert.deepEqual(calls, [], 'deny before CLI/cloud work');
    assert.deepEqual(spawned, []);
    assert.deepEqual(kills, []);
    assert.equal(fs.readFileSync(statePath, 'utf8'), before, 'deny before state write');
  }
});

test('apply rejects an explicit ID change while the saved configured host is healthy', async (t) => {
  const tmp = fs.mkdtempSync(path.join(tempRoot, 'ctm-devtunnel-origin-id-healthy-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const origin = 'https://savedhealthy-3456.usw2.devtunnels.ms';
  seedManagedState(tmp, {
    pid: process.pid, tunnel_id: 'ctm-savedhealthy', desired_running: true,
    origin, mobile_url: `${origin}/m/`, host_header_mode: 'passthrough',
  });
  const calls = [];
  const spawned = [];
  const result = await applyMicrosoftDevTunnelSetup({ tunnel_id: 'ctm-different123' }, {
    configDir: tmp,
    execFile: async (file, args) => {
      calls.push([file, args]);
      if (file === 'ps') return { stdout: 'devtunnel host ctm-savedhealthy --host-header unchanged --origin-header unchanged\n', stderr: '' };
      if (args[0] === '--version') return { stdout: 'devtunnel 1.0.1886\n', stderr: '' };
      if (args[0] === 'user' && args[1] === 'show') return { stdout: 'Logged in as owner@example.com\n', stderr: '' };
      return { stdout: '', stderr: '' };
    },
    spawn: (...args) => { spawned.push(args); throw new Error('healthy configured host must not be retargeted'); },
  });
  assert.equal(result.ok, false);
  assert.equal(result.error_code, 'devtunnel_origin_migration_required');
  assert.deepEqual(spawned, []);
  assert.equal(calls.some(([, args]) => ['create', 'port', 'access'].includes(args[0])), false);
  const state = loadManagedTunnelState({ configDir: tmp });
  assert.equal(state.tunnel_id, 'ctm-savedhealthy');
  assert.equal(state.origin, origin);
});

test('apply rejects a ready host URL that changes saved origin or violates canonical origin', async (t) => {
  const cases = [
    { name: 'wrong cluster', outputOrigin: 'https://abcd1234-3456.usw2.devtunnels.ms' },
    { name: 'wrong hostname', outputOrigin: 'https://different-3456.usw3.devtunnels.ms' },
    { name: 'wrong port', outputOrigin: 'https://abcd1234-3456.usw3.devtunnels.ms:444' },
    { name: 'wrong protocol', outputOrigin: 'http://abcd1234-3456.usw3.devtunnels.ms/' },
    { name: 'path laundering', outputOrigin: `${PIN_USW3}/unexpected` },
    { name: 'query laundering', outputOrigin: `${PIN_USW3}?redirect=https://elsewhere.example` },
    { name: 'fragment laundering', outputOrigin: `${PIN_USW3}#redirect` },
    { name: 'credentials', outputOrigin: 'https://user:@abcd1234-3456.usw3.devtunnels.ms/' },
    { name: 'backslash laundering', outputOrigin: `${PIN_USW3}\\@elsewhere.example` },
    { name: 'control character laundering', outputOrigin: `${PIN_USW3}\u0001` },
    { name: 'canonical mismatch', outputOrigin: PIN_USW3, canonical: 'https://canonical.example' },
    { name: 'malformed saved origin', outputOrigin: PIN_USW3, savedOrigin: `${PIN_USW3}/unexpected` },
    { name: 'malformed canonical origin', outputOrigin: PIN_USW3, canonical: 'https://canonical.example/path' },
  ];
  for (const scenario of cases) {
    const savedOrigin = scenario.savedOrigin || PIN_USW3;
    const { tmp, spawned, fs: pinFs } = pinSetup(t, { tunnel_id: PIN_ID, origin: savedOrigin, mobile_url: `${savedOrigin}/m/`, inspect_url: 'https://saved-inspect.usw3.devtunnels.ms/', host_header_mode: 'default' });
    const statePath = path.join(tmp, 'microsoft-dev-tunnel', 'managed-tunnel.json');
    const before = fs.readFileSync(statePath, 'utf8');
    const kills = [];
    const result = await applyMicrosoftDevTunnelSetup({}, {
      configDir: tmp, port: 3456, fs: pinFs, pinCluster: false,
      ownerTunnelFlags: { strFlag: (name, fallback) => name === 'CTM_CANONICAL_PUBLIC_ORIGIN' ? (scenario.canonical || fallback) : fallback },
      execFile: async (file, args) => {
        if (file === 'pgrep') throw Object.assign(new Error('pgrep: no process matched'), { code: 1, stdout: '' });
        if (args[0] === '--version') return { stdout: 'devtunnel 1.0.1886\n', stderr: '' };
        if (args[0] === 'user' && args[1] === 'show') return { stdout: 'Logged in as owner@example.com\n', stderr: '' };
        return { stdout: '', stderr: '' };
      },
      spawn: (file, args) => {
        spawned.push(args);
        return pinFakeChild(52001, (child) => child.stdout.emit('data', `Connect via browser: ${scenario.outputOrigin}\n`));
      },
      kill: (pid, signal) => kills.push([pid, signal]),
    });
    assert.equal(result.ok, false, scenario.name);
    assert.equal(result.error_code, 'devtunnel_origin_migration_required', scenario.name);
    assert.match(result.error, /saved URL is preserved|deliberate local migration/i);
    const deniedByPreflight = ['canonical mismatch', 'malformed saved origin', 'malformed canonical origin'].includes(scenario.name);
    assert.equal(spawned.length, deniedByPreflight ? 0 : 1, `${scenario.name}: expected replacement-attempt count`);
    assert.deepEqual(kills, deniedByPreflight ? [] : [[-52001, 'SIGTERM']], `${scenario.name}: only an attempted replacement child may be cleaned up`);
    if (deniedByPreflight) assert.equal(fs.readFileSync(statePath, 'utf8'), before, `${scenario.name}: configuration denial leaves bytes unchanged`);
    const state = loadManagedTunnelState({ configDir: tmp });
    assert.equal(state.tunnel_id, PIN_ID, `${scenario.name}: retain saved ID`);
    assert.equal(state.origin, savedOrigin, `${scenario.name}: retain saved origin`);
    assert.equal(state.mobile_url, `${savedOrigin}/m/`, `${scenario.name}: retain saved mobile URL`);
    assert.equal(state.inspect_url, 'https://saved-inspect.usw3.devtunnels.ms/', `${scenario.name}: retain saved inspect URL`);
    assert.equal(state.host_header_mode, 'default', `${scenario.name}: retain saved header intent`);
    assert.equal(state.pid, 0, `${scenario.name}: retain saved absent PID`);
    assert.equal(state.desired_running, true, `${scenario.name}: retain desired-running intent`);
  }
});

test('fresh host publication fails closed when configured canonical origin differs', async (t) => {
  const { tmp, spawned, fs: pinFs } = pinSetup(t, { tunnel_id: PIN_ID, origin: '', desired_running: true });
  const kills = [];
  const result = await applyMicrosoftDevTunnelSetup({}, {
    configDir: tmp, port: 3456, fs: pinFs, pinCluster: false,
    ownerTunnelFlags: { strFlag: (name, fallback) => name === 'CTM_CANONICAL_PUBLIC_ORIGIN' ? 'https://canonical.example' : fallback },
    execFile: async (file, args) => {
      if (file === 'pgrep') throw Object.assign(new Error('pgrep: no process matched'), { code: 1, stdout: '' });
      if (args[0] === '--version') return { stdout: 'devtunnel 1.0.1886\n', stderr: '' };
      if (args[0] === 'user' && args[1] === 'show') return { stdout: 'Logged in as owner@example.com\n', stderr: '' };
      return { stdout: '', stderr: '' };
    },
    spawn: (file, args) => {
      spawned.push(args);
      return pinFakeChild(52004, (child) => child.stdout.emit('data', `Connect via browser: ${PIN_USW3}\n`));
    },
    kill: (pid, signal) => kills.push([pid, signal]),
  });
  assert.equal(result.ok, false);
  assert.equal(result.error_code, 'devtunnel_origin_migration_required');
  assert.equal(spawned.length, 1);
  assert.deepEqual(kills, [[-52004, 'SIGTERM']]);
  const state = loadManagedTunnelState({ configDir: tmp });
  assert.equal(state.tunnel_id, PIN_ID);
  assert.equal(state.origin, '');
  assert.equal(state.pid, 0);
});

test('apply does not publish a fresh URL containing only an attacker suffix match', async (t) => {
  const tmp = fs.mkdtempSync(path.join(tempRoot, 'ctm-devtunnel-provider-suffix-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const statePath = path.join(tmp, 'microsoft-dev-tunnel', 'managed-tunnel.json');
  const kills = [];
  let child;
  let spawnCount = 0;
  const resultPromise = applyMicrosoftDevTunnelSetup({}, {
    configDir: tmp, port: 3456, ownerTunnelFlags: { strFlag: (_name, fallback) => fallback },
    execFile: async (file, args) => {
      if (file === 'pgrep') throw Object.assign(new Error('pgrep: no process matched'), { code: 1, stdout: '' });
      if (args[0] === '--version') return { stdout: 'devtunnel 1.0.1886\n', stderr: '' };
      if (args[0] === 'user' && args[1] === 'show') return { stdout: 'Logged in as owner@example.com\n', stderr: '' };
      return { stdout: '', stderr: '' };
    },
    spawn: () => {
      spawnCount += 1;
      child = new EventEmitter(); child.stdout = new EventEmitter(); child.stderr = new EventEmitter(); child.pid = 53011;
      process.nextTick(() => {
        child.stdout.emit('data', 'Connect via browser: https://fixture.devtunnels.ms.attacker.example\n');
        setImmediate(() => child.emit('exit', 1));
      });
      return child;
    },
    kill: (pid, signal) => kills.push([pid, signal]),
  });
  const result = await resultPromise;
  assert.equal(result.ok, false);
  assert.equal(result.error_code, 'devtunnel_start_failed');
  assert.equal(spawnCount, 1);
  assert.deepEqual(kills, [[-53011, 'SIGTERM']]);
  assert.equal(fs.existsSync(statePath), false, 'attacker suffix is not published as a fresh managed URL');
  assert.doesNotMatch(result.error, /fixture\.devtunnels\.ms|attacker\.example/, 'raw untrusted URL is not returned in the error');
});

test('host readiness waits for URL token completion before resolving or publishing', async (t) => {
  for (const suffix of ['/unexpected\n', '.attacker.example\n']) {
    const origin = 'https://streamfixture-3456.usw3.devtunnels.ms';
    const { tmp, fs: pinFs } = pinSetup(t, {
      tunnel_id: 'ctm-streamfixture', origin, mobile_url: `${origin}/m/`,
      inspect_url: 'https://streamfixture-inspect.usw3.devtunnels.ms/', desired_running: true,
    });
    const statePath = path.join(tmp, 'microsoft-dev-tunnel', 'managed-tunnel.json');
    const before = loadManagedTunnelState({ configDir: tmp });
    const identityOf = (state) => ({
      tunnel_id: state.tunnel_id, origin: state.origin, mobile_url: state.mobile_url,
      inspect_url: state.inspect_url, pid: state.pid,
    });
    let child;
    let spawnCount = 0;
    let settled = false;
    let notifySpawn;
    const spawned = new Promise((resolve) => { notifySpawn = resolve; });
    const kills = [];
    const starting = applyMicrosoftDevTunnelSetup({}, {
      configDir: tmp, port: 3456, fs: pinFs, pinCluster: false,
      ownerTunnelFlags: { strFlag: (_name, fallback) => fallback },
      execFile: async (file, args) => {
        if (file === 'pgrep') throw Object.assign(new Error('pgrep: no process matched'), { code: 1, stdout: '' });
        if (args[0] === '--version') return { stdout: 'devtunnel 1.0.1886\n', stderr: '' };
        if (args[0] === 'user' && args[1] === 'show') return { stdout: 'Logged in as owner@example.com\n', stderr: '' };
        return { stdout: '', stderr: '' };
      },
      spawn: () => {
        spawnCount += 1;
        child = new EventEmitter(); child.stdout = new EventEmitter(); child.stderr = new EventEmitter(); child.pid = 53012;
        process.nextTick(() => notifySpawn(child));
        return child;
      },
      kill: (pid, signal) => kills.push([pid, signal]),
    }).then((result) => { settled = true; return result; });
    await spawned;
    child.stdout.emit('data', `Connect via browser: ${origin}`);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(settled, false, 'bare EOF prefix does not complete a provider URL token');
    assert.deepEqual(identityOf(loadManagedTunnelState({ configDir: tmp })), identityOf(before), 'partial URL cannot publish identity or PID');

    child.stdout.emit('data', suffix);
    if (suffix.includes('.attacker.example')) setImmediate(() => child.emit('exit', 1));
    const result = await starting;
    assert.equal(result.ok, false);
    assert.equal(spawnCount, 1);
    assert.deepEqual(kills, [[-53012, 'SIGTERM']]);
    assert.deepEqual(identityOf(loadManagedTunnelState({ configDir: tmp })), identityOf(before));
    assert.equal(fs.readFileSync(statePath, 'utf8').includes('attacker.example'), false);
  }
});

test('host readiness accepts a complete provider URL split across chunks exactly once', async (t) => {
  const tmp = fs.mkdtempSync(path.join(tempRoot, 'ctm-devtunnel-provider-split-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const statePath = path.join(tmp, 'microsoft-dev-tunnel', 'managed-tunnel.json');
  let child;
  let spawnCount = 0;
  let notifySpawn;
  const spawned = new Promise((resolve) => { notifySpawn = resolve; });
  let settled = false;
  const starting = applyMicrosoftDevTunnelSetup({}, {
    configDir: tmp, port: 3456,
    ownerTunnelFlags: { strFlag: (_name, fallback) => fallback },
    execFile: async (file, args) => {
      if (file === 'pgrep') throw Object.assign(new Error('pgrep: no process matched'), { code: 1, stdout: '' });
      if (args[0] === '--version') return { stdout: 'devtunnel 1.0.1886\n', stderr: '' };
      if (args[0] === 'user' && args[1] === 'show') return { stdout: 'Logged in as owner@example.com\n', stderr: '' };
      return { stdout: '', stderr: '' };
    },
    spawn: () => {
      spawnCount += 1;
      child = new EventEmitter(); child.stdout = new EventEmitter(); child.stderr = new EventEmitter(); child.pid = 53013;
      process.nextTick(() => notifySpawn(child));
      return child;
    },
    kill: () => {},
  }).then((result) => { settled = true; return result; });
  await spawned;
  child.stdout.emit('data', 'Connect via browser: https://split-3456.usw3.devtunnels.');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(settled, false);
  assert.equal(fs.existsSync(statePath), false);
  child.stdout.emit('data', 'ms\n');
  const result = await starting;
  assert.equal(result.ok, true);
  assert.equal(result.origin, 'https://split-3456.usw3.devtunnels.ms');
  assert.equal(spawnCount, 1);
  assert.equal(loadManagedTunnelState({ configDir: tmp }).origin, result.origin);
});

test('origin publication accepts same-origin trailing slash and default HTTPS port', async (t) => {
  const { tmp, spawned, fs: pinFs } = pinSetup(t, { tunnel_id: PIN_ID, origin: PIN_USW3, mobile_url: `${PIN_USW3}/m/` });
  const result = await applyMicrosoftDevTunnelSetup({}, {
    configDir: tmp, port: 3456, fs: pinFs, pinCluster: false,
    execFile: async (file, args) => {
      if (file === 'pgrep') throw Object.assign(new Error('pgrep: no process matched'), { code: 1, stdout: '' });
      if (args[0] === '--version') return { stdout: 'devtunnel 1.0.1886\n', stderr: '' };
      if (args[0] === 'user' && args[1] === 'show') return { stdout: 'Logged in as owner@example.com\n', stderr: '' };
      return { stdout: '', stderr: '' };
    },
    spawn: (file, args) => {
      spawned.push(args);
      return pinFakeChild(52003, (child) => child.stdout.emit('data', `Connect via browser: ${PIN_USW3}:443/\n`));
    },
  });
  assert.equal(result.ok, true);
  assert.equal(result.origin, PIN_USW3);
  assert.equal(spawned.length, 1);
});

test('restore origin mismatch returns migration remedy and retains saved identity fields', async (t) => {
  const { tmp, spawned, fs: pinFs } = pinSetup(t, {
    tunnel_id: PIN_ID, origin: PIN_USW3, mobile_url: `${PIN_USW3}/m/`,
    inspect_url: 'https://saved-inspect.usw3.devtunnels.ms/', host_header_mode: 'default',
  });
  const kills = [];
  const result = await restoreMicrosoftDevTunnelHost({
    configDir: tmp, port: 3456, execFile: async (file, args) => {
      if (file === 'pgrep') throw Object.assign(new Error('pgrep: no process matched'), { code: 1, stdout: '' });
      if (args[0] === 'user' && args[1] === 'show') return { stdout: 'Logged in as owner@example.com\n', stderr: '' };
      return { stdout: '', stderr: '' };
    },
    spawn: (file, args) => {
      spawned.push(args);
      return pinFakeChild(52002, (child) => child.stdout.emit('data', 'Connect via browser: https://abcd1234-3456.usw2.devtunnels.ms\n'));
    },
    fs: pinFs, pinCluster: false,
    kill: (pid, signal) => kills.push([pid, signal]),
  });
  assert.equal(result.ok, false);
  assert.equal(result.error_code, 'devtunnel_origin_migration_required');
  assert.match(result.error, /deliberate local migration/i);
  assert.equal(spawned.length, 1);
  assert.deepEqual(kills, [[-52002, 'SIGTERM']]);
  const state = loadManagedTunnelState({ configDir: tmp });
  assert.equal(state.tunnel_id, PIN_ID);
  assert.equal(state.origin, PIN_USW3);
  assert.equal(state.mobile_url, `${PIN_USW3}/m/`);
  assert.equal(state.inspect_url, 'https://saved-inspect.usw3.devtunnels.ms/');
  assert.equal(state.host_header_mode, 'default');
  assert.equal(state.pid, 0, 'retain the saved absent PID instead of clearing or adopting another process');
  assert.equal(state.restore_error, result.error);
});

test('restoreMicrosoftDevTunnelHost accepts a saved default-header fallback host', async () => {
  const tmp = fs.mkdtempSync(path.join(tempRoot, 'ctm-devtunnel-restore-default-header-test-'));
  const setupDir = path.join(tmp, 'microsoft-dev-tunnel');
  fs.mkdirSync(setupDir, { recursive: true });
  fs.writeFileSync(path.join(setupDir, 'managed-tunnel.json'), JSON.stringify({
    version: 1,
    pid: process.pid,
    tunnel_id: 'ctm-defaultheader123',
    desired_running: true,
    host_header_mode: 'default',
    origin: 'https://defaultheader123-3456.usw2.devtunnels.ms',
    mobile_url: 'https://defaultheader123-3456.usw2.devtunnels.ms/m/',
    started_at: new Date().toISOString(),
  }));
  const execFile = async (file, args) => {
    if (file === 'ps') return { stdout: 'devtunnel host ctm-defaultheader123\n', stderr: '' };
    if (args[0] === 'access' && args[1] === 'list') {
      return { stdout: '{"accessControlEntries":[{"subjects":["anonymous"],"scopes":["connect"],"accessType":"allow"}]}\n', stderr: '' };
    }
    return { stdout: '', stderr: '' };
  };
  const spawn = () => {
    throw new Error('default-header fallback host should be reused');
  };

  const result = await restoreMicrosoftDevTunnelHost({
    configDir: tmp,
    port: 3456,
    repairAccess: true,
    execFile,
    spawn,
  });

  assert.equal(result.ok, true);
  assert.equal(result.restored, false);
  assert.equal(result.already_running, true);
  assert.equal(result.managed_tunnel.running, true);
  assert.equal(result.managed_tunnel.needs_restart_for_header_passthrough, false);
  assert.equal(result.managed_tunnel.host_header_mode, 'default');
});

test('restoreMicrosoftDevTunnelHost respects stopped managed tunnel intent', async () => {
  const tmp = fs.mkdtempSync(path.join(tempRoot, 'ctm-devtunnel-restore-stopped-test-'));
  const setupDir = path.join(tmp, 'microsoft-dev-tunnel');
  fs.mkdirSync(setupDir, { recursive: true });
  fs.writeFileSync(path.join(setupDir, 'managed-tunnel.json'), JSON.stringify({
    version: 1,
    pid: null,
    tunnel_id: 'ctm-stopped123',
    desired_running: false,
    origin: 'https://stopped123-3456.usw2.devtunnels.ms',
    stopped_at: new Date().toISOString(),
  }));
  const spawn = () => {
    throw new Error('restore should not spawn when desired_running is false');
  };

  const result = await restoreMicrosoftDevTunnelHost({ configDir: tmp, port: 3456, spawn });

  assert.equal(result.ok, true);
  assert.equal(result.restored, false);
  assert.equal(result.reason, 'not_desired');
});

test('stopped restore intent is a no-effect return even when a live host is present', async () => {
  for (const host of [
    { name: 'usable', host_header_mode: 'passthrough', commandSuffix: ' --host-header unchanged --origin-header unchanged' },
    { name: 'unusable header policy', host_header_mode: 'passthrough', commandSuffix: '' },
  ]) {
    const tmp = fs.mkdtempSync(path.join(tempRoot, `ctm-devtunnel-stopped-live-${host.name.replace(/ /g, '-')}-`));
    const statePath = path.join(tmp, 'microsoft-dev-tunnel', 'managed-tunnel.json');
    const tunnelId = 'ctm-stoppedlive123';
    const state = {
      version: 1,
      pid: process.pid,
      tunnel_id: tunnelId,
      desired_running: false,
      host_header_mode: host.host_header_mode,
      origin: 'https://stoppedlive123-3456.usw2.devtunnels.ms',
      mobile_url: 'https://stoppedlive123-3456.usw2.devtunnels.ms/m/',
      stopped_at: '2026-10-09T00:00:00.000Z',
    };
    fs.mkdirSync(path.dirname(statePath), { recursive: true });
    fs.writeFileSync(statePath, JSON.stringify(state));
    const before = fs.readFileSync(statePath, 'utf8');
    const kills = [];
    const spawned = [];
    const cloudMutations = [];
    let censusCalls = 0;
    const result = await restoreMicrosoftDevTunnelHost({
      configDir: tmp,
      forceRestart: true,
      execFile: async (file, args) => {
        if (file === 'pgrep') {
          censusCalls += 1;
          throw new Error('stopped intent must return before census');
        }
        if (file === 'ps' && args[0] === '-p') return { stdout: `devtunnel host ${tunnelId}${host.commandSuffix}\n`, stderr: '' };
        if (['create', 'port', 'access'].includes(args[0]) && (args[0] !== 'access' || args[1] !== 'list')) cloudMutations.push(args);
        return { stdout: '', stderr: '' };
      },
      kill: (...args) => kills.push(args),
      spawn: (...args) => { spawned.push(args); throw new Error('stopped intent must not spawn'); },
    });

    assert.equal(result.ok, true, host.name);
    assert.equal(result.restored, false, host.name);
    assert.equal(result.reason, 'not_desired', host.name);
    assert.equal(result.managed_tunnel.running, true, 'diagnostic remains truthful');
    assert.equal(censusCalls, 0, 'stopped intent returns before replacement preflight');
    assert.deepEqual(kills, [], 'restore is not an explicit stop request');
    assert.deepEqual(cloudMutations, []);
    assert.deepEqual(spawned, []);
    assert.equal(fs.readFileSync(statePath, 'utf8'), before, 'saved state bytes remain unchanged');
  }
});

test('restore rejects saved/canonical origin conflicts before replacement effects', async (t) => {
  const savedOrigin = 'https://known-3456.usw3.devtunnels.ms';
  const scenarios = [
    { name: 'healthy forced restart conflict', canonical: 'https://other-3456.usw3.devtunnels.ms', forceRestart: true },
    { name: 'malformed canonical origin', canonical: 'https://other-3456.usw3.devtunnels.ms/path', forceRestart: true },
    { name: 'malformed saved origin', savedOrigin: `${savedOrigin}/path`, canonical: '', forceRestart: true },
    { name: 'unusable header host conflict', canonical: 'https://other-3456.usw3.devtunnels.ms', ownerAuthConfigured: true },
  ];
  for (const scenario of scenarios) {
    const tmp = fs.mkdtempSync(path.join(tempRoot, 'ctm-devtunnel-origin-preflight-'));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const statePath = path.join(tmp, 'microsoft-dev-tunnel', 'managed-tunnel.json');
    const origin = scenario.savedOrigin || savedOrigin;
    const state = {
      version: 1, pid: process.pid, tunnel_id: 'ctm-originpreflight', desired_running: true,
      origin, mobile_url: `${savedOrigin}/m/`, inspect_url: 'https://known-inspect.usw3.devtunnels.ms/',
      host_header_mode: 'passthrough',
    };
    fs.mkdirSync(path.dirname(statePath), { recursive: true });
    fs.writeFileSync(statePath, JSON.stringify(state));
    const before = fs.readFileSync(statePath, 'utf8');
    const kills = [];
    const cloudMutations = [];
    const spawned = [];
    let censusCalls = 0;
    let hostRunning = true;
    const commandLine = `devtunnel host ctm-originpreflight${scenario.ownerAuthConfigured ? '' : ' --host-header unchanged --origin-header unchanged'}`;
    const result = await restoreMicrosoftDevTunnelHost({
      configDir: tmp, port: 3456, forceRestart: scenario.forceRestart === true,
      ownerAuthConfigured: scenario.ownerAuthConfigured === true,
      ownerTunnelFlags: { strFlag: (name, fallback) => name === 'CTM_CANONICAL_PUBLIC_ORIGIN' ? scenario.canonical : fallback },
      execFile: async (file, args) => {
        if (file === 'ps' && args[0] === '-p') return { stdout: hostRunning ? `${commandLine}\n` : '', stderr: '' };
        if (file === 'pgrep') {
          censusCalls += 1;
          return { stdout: hostRunning ? `${process.pid}\n` : '', stderr: '' };
        }
        if (file === 'ps' && args[0] === '-o') {
          return { stdout: hostRunning ? `${process.pid} 1 00:00:05 ${commandLine}\n` : '', stderr: '' };
        }
        if (args[0] === '--version') return { stdout: 'devtunnel 1.0.1886\n', stderr: '' };
        if (args[0] === 'user' && args[1] === 'show') return { stdout: 'Logged in as owner@example.com\n', stderr: '' };
        if (args[0] === 'create' || (args[0] === 'port' && args[1] === 'create')
          || (args[0] === 'access' && ['create', 'reset'].includes(args[1]))) cloudMutations.push(args);
        if (args[0] === 'access' && args[1] === 'list') {
          return { stdout: '{"accessControlEntries":[{"subjects":["anonymous"],"scopes":["connect"],"accessType":"allow"}]}\n', stderr: '' };
        }
        return { stdout: '', stderr: '' };
      },
      spawn: (file, args) => {
        spawned.push(args);
        return pinFakeChild(54001, (child) => child.stdout.emit('data', `Connect via browser: ${savedOrigin}\n`));
      },
      kill: (...args) => { kills.push(args); if (args[0] === -process.pid) hostRunning = false; },
    });
    assert.deepEqual(kills, [], `${scenario.name}: do not kill saved or replacement PIDs`);
    assert.deepEqual(cloudMutations, [], `${scenario.name}: no cloud mutation`);
    assert.deepEqual(spawned, [], `${scenario.name}: no replacement spawn`);
    assert.equal(fs.readFileSync(statePath, 'utf8'), before, `${scenario.name}: saved bytes unchanged`);
    assert.equal(result.ok, false, scenario.name);
    assert.equal(result.restored, false, scenario.name);
    assert.equal(result.error_code, 'devtunnel_origin_migration_required', scenario.name);
    assert.match(result.error, /deliberate local migration/i, scenario.name);
    assert.equal(result.managed_tunnel.running, true, `${scenario.name}: diagnostic remains truthful`);
    assert.equal(censusCalls, 1, `${scenario.name}: successful census precedes origin preflight`);
  }
});

test('restore permits a forced restart when saved and canonical origins match', async (t) => {
  const tmp = fs.mkdtempSync(path.join(tempRoot, 'ctm-devtunnel-origin-preflight-match-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const origin = 'https://known-3456.usw3.devtunnels.ms';
  seedManagedState(tmp, {
    pid: process.pid, tunnel_id: 'ctm-originmatch', desired_running: true,
    origin, mobile_url: `${origin}/m/`, inspect_url: 'https://known-inspect.usw3.devtunnels.ms/',
    host_header_mode: 'passthrough',
  });
  const kills = [];
  const spawned = [];
  let hostRunning = true;
  const result = await restoreMicrosoftDevTunnelHost({
    configDir: tmp, port: 3456, forceRestart: true,
    ownerTunnelFlags: { strFlag: (name, fallback) => name === 'CTM_CANONICAL_PUBLIC_ORIGIN' ? origin : fallback },
    execFile: async (file, args) => {
      if (file === 'ps' && args[0] === '-p') return { stdout: hostRunning ? 'devtunnel host ctm-originmatch --host-header unchanged --origin-header unchanged\n' : '', stderr: '' };
      if (file === 'pgrep') return { stdout: hostRunning ? `${process.pid}\n` : '', stderr: '' };
      if (args[0] === '--version') return { stdout: 'devtunnel 1.0.1886\n', stderr: '' };
      if (args[0] === 'user' && args[1] === 'show') return { stdout: 'Logged in as owner@example.com\n', stderr: '' };
      if (args[0] === 'access' && args[1] === 'list') return { stdout: '{"accessControlEntries":[{"subjects":["anonymous"],"scopes":["connect"],"accessType":"allow"}]}\n', stderr: '' };
      return { stdout: '', stderr: '' };
    },
    spawn: (file, args) => {
      spawned.push(args);
      return pinFakeChild(54002, (child) => child.stdout.emit('data', `Connect via browser: ${origin}\n`));
    },
    kill: (...args) => { kills.push(args); if (args[0] === -process.pid) hostRunning = false; },
  });
  assert.equal(result.ok, true);
  assert.equal(result.restored, true);
  assert.equal(result.managed_tunnel.origin, origin);
  assert.deepEqual(kills, [[-process.pid, 'SIGTERM']]);
  assert.equal(spawned.length, 1);
});

test('apply rejects origin conflicts and malformed canonical config before cold-start effects', async (t) => {
  const savedOrigin = 'https://applyknown-3456.usw3.devtunnels.ms';
  const scenarios = [
    { name: 'saved/canonical conflict', saved: true, canonical: 'https://applyother-3456.usw3.devtunnels.ms' },
    { name: 'fresh malformed canonical', saved: false, canonical: 'https://applyother-3456.usw3.devtunnels.ms/path' },
  ];
  for (const scenario of scenarios) {
    const tmp = fs.mkdtempSync(path.join(tempRoot, 'ctm-devtunnel-apply-origin-preflight-'));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const statePath = path.join(tmp, 'microsoft-dev-tunnel', 'managed-tunnel.json');
    let before = null;
    if (scenario.saved) {
      fs.mkdirSync(path.dirname(statePath), { recursive: true });
      fs.writeFileSync(statePath, JSON.stringify({
        version: 1, pid: null, tunnel_id: 'ctm-applyknown', desired_running: true,
        origin: savedOrigin, mobile_url: `${savedOrigin}/m/`, inspect_url: 'https://applyknown-inspect.usw3.devtunnels.ms/',
        host_header_mode: 'passthrough',
      }));
      before = fs.readFileSync(statePath, 'utf8');
    }
    const calls = [];
    const mutations = [];
    const spawned = [];
    const kills = [];
    const result = await applyMicrosoftDevTunnelSetup({}, {
      configDir: tmp, port: 3456,
      ownerTunnelFlags: { strFlag: (name, fallback) => name === 'CTM_CANONICAL_PUBLIC_ORIGIN' ? scenario.canonical : fallback },
      execFile: async (file, args) => {
        calls.push([file, args]);
        if (file === 'pgrep') throw Object.assign(new Error('pgrep: no process matched'), { code: 1, stdout: '' });
        if (args[0] === '--version') return { stdout: 'devtunnel 1.0.1886\n', stderr: '' };
        if (args[0] === 'user' && args[1] === 'show') return { stdout: 'Logged in as owner@example.com\n', stderr: '' };
        if (args[0] === 'create' || (args[0] === 'port' && args[1] === 'create')
          || (args[0] === 'access' && ['create', 'reset'].includes(args[1]))) mutations.push(args);
        if (args[0] === 'access' && args[1] === 'list') {
          return { stdout: '{"accessControlEntries":[{"subjects":["anonymous"],"scopes":["connect"],"accessType":"allow"}]}\n', stderr: '' };
        }
        return { stdout: '', stderr: '' };
      },
      spawn: (file, args) => {
        spawned.push(args);
        return pinFakeChild(54003, (child) => child.stdout.emit('data', `Connect via browser: ${savedOrigin}\n`));
      },
      kill: (...args) => kills.push(args),
    });
    assert.deepEqual(calls, [], `${scenario.name}: no CLI/census work`);
    assert.deepEqual(mutations, [], `${scenario.name}: no cloud mutation`);
    assert.deepEqual(spawned, [], `${scenario.name}: no host spawn`);
    assert.deepEqual(kills, [], `${scenario.name}: no child cleanup needed`);
    assert.equal(result.error_code, 'devtunnel_origin_migration_required', scenario.name);
    if (scenario.saved) assert.equal(fs.readFileSync(statePath, 'utf8'), before, `${scenario.name}: saved bytes unchanged`);
    else assert.equal(fs.existsSync(statePath), false, `${scenario.name}: no managed identity created`);
  }
});

test('restoreMicrosoftDevTunnelHost reports missing devtunnel CLI distinctly', async () => {
  const tmp = fs.mkdtempSync(path.join(tempRoot, 'ctm-devtunnel-restore-missing-cli-test-'));
  const setupDir = path.join(tmp, 'microsoft-dev-tunnel');
  fs.mkdirSync(setupDir, { recursive: true });
  fs.writeFileSync(path.join(setupDir, 'managed-tunnel.json'), JSON.stringify({
    version: 1,
    pid: null,
    tunnel_id: 'ctm-missingcli123',
    desired_running: true,
    origin: 'https://missingcli123-3456.usw2.devtunnels.ms',
  }));
  const execFile = async (file) => {
    if (file === 'devtunnel') {
      const err = new Error('spawn devtunnel ENOENT');
      err.code = 'ENOENT';
      throw err;
    }
    return { stdout: '', stderr: '' };
  };

  const result = await restoreMicrosoftDevTunnelHost({ configDir: tmp, port: 3456, execFile });

  assert.equal(result.ok, false);
  assert.equal(result.restored, false);
  assert.equal(result.error_code, 'devtunnel_cli_missing');
  const state = loadManagedTunnelState({ configDir: tmp });
  assert.equal(state.desired_running, true);
  assert.match(state.restore_error, /not installed|not on PATH/i);
});

test('keep-awake mode starts scoped caffeinate and can be disabled', async () => {
  const tmp = fs.mkdtempSync(path.join(tempRoot, 'ctm-devtunnel-awake-test-'));
  const calls = [];
  const kills = [];
  const parentPid = 24680;
  const keepPid = process.pid;
  const spawn = (file, args, opts) => {
    const child = new EventEmitter();
    child.pid = keepPid;
    calls.push([file, args, opts]);
    return child;
  };
  const execFile = async (file, args) => {
    if (file === 'ps' && args[1] === String(keepPid)) {
      return { stdout: `/usr/bin/caffeinate -i -m -s -w ${parentPid}\n`, stderr: '' };
    }
    return { stdout: '', stderr: '' };
  };

  const enabled = await enableMicrosoftDevTunnelKeepAwake({
    configDir: tmp,
    platform: 'darwin',
    parentPid,
    spawn,
    execFile,
  });

  assert.equal(enabled.ok, true);
  assert.equal(enabled.keep_awake.running, true);
  assert.deepEqual(calls[0][0], 'caffeinate');
  assert.deepEqual(calls[0][1], ['-i', '-m', '-s', '-w', String(parentPid)]);
  assert.equal(loadKeepAwakeState({ configDir: tmp }).enabled, true);

  const disabled = await disableMicrosoftDevTunnelKeepAwake({
    configDir: tmp,
    platform: 'darwin',
    parentPid,
    execFile,
    kill: (pid, signal) => kills.push([pid, signal]),
  });

  assert.equal(disabled.ok, true);
  assert.equal(disabled.keep_awake.enabled, false);
  assert.deepEqual(kills, [[-keepPid, 'SIGTERM']]);
});

test('keep-awake status is read-only and reports stale pid without spawning', async () => {
  const tmp = fs.mkdtempSync(path.join(tempRoot, 'ctm-devtunnel-awake-status-test-'));
  const setupDir = path.join(tmp, 'microsoft-dev-tunnel');
  fs.mkdirSync(setupDir, { recursive: true });
  fs.writeFileSync(path.join(setupDir, 'keep-awake.json'), JSON.stringify({
    version: 1,
    enabled: true,
    pid: 0,
    parent_pid: 12345,
    command: 'caffeinate -i -m -s -w 12345',
  }));
  const spawn = () => {
    throw new Error('status reads must not spawn caffeinate');
  };

  const status = await getMicrosoftDevTunnelKeepAwakeStatus({
    configDir: tmp,
    platform: 'darwin',
    spawn,
  });

  assert.equal(status.enabled, true);
  assert.equal(status.running, false);
});

test('availability watchdog restores desired tunnel and annotates state', async () => {
  const tmp = fs.mkdtempSync(path.join(tempRoot, 'ctm-devtunnel-watchdog-test-'));
  const setupDir = path.join(tmp, 'microsoft-dev-tunnel');
  fs.mkdirSync(setupDir, { recursive: true });
  fs.writeFileSync(path.join(setupDir, 'managed-tunnel.json'), JSON.stringify({
    version: 1,
    pid: 0,
    tunnel_id: 'ctm-watchdog123',
    desired_running: true,
    origin: 'https://watchdog123-3456.usw2.devtunnels.ms',
    mobile_url: 'https://watchdog123-3456.usw2.devtunnels.ms/m/',
  }));
  const execFile = async (file, args) => {
    if (file === 'pgrep') throw Object.assign(new Error('pgrep: no process matched'), { code: 1, stdout: '' });
    if (file === 'ps') return { stdout: 'devtunnel host ctm-watchdog123 --host-header unchanged --origin-header unchanged\n', stderr: '' };
    if (args[0] === 'user' && args[1] === 'show') return { stdout: 'Logged in as owner@example.com\n', stderr: '' };
    return { stdout: '', stderr: '' };
  };
  const spawn = () => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.pid = process.pid;
    process.nextTick(() => {
      child.stdout.emit('data', 'Connect via browser: https://watchdog123-3456.usw2.devtunnels.ms\n');
    });
    return child;
  };

  const result = await checkMicrosoftDevTunnelAvailability({
    configDir: tmp,
    port: 3456,
    execFile,
    spawn,
  });

  assert.equal(result.ok, true);
  assert.equal(result.recovered, true);
  assert.equal(result.managed_tunnel.running, true);
  const state = loadManagedTunnelState({ configDir: tmp });
  assert.equal(state.pid, process.pid);
  assert.ok(state.last_watchdog_check_at);
  assert.ok(state.last_watchdog_recovered_at);
  assert.equal(state.watchdog_error, '');
});

test('availability check preserves CTM-authenticated access without restarting host (anonymous opt-in)', async () => {
  const tmp = fs.mkdtempSync(path.join(tempRoot, 'ctm-devtunnel-repair-access-test-'));
  const setupDir = path.join(tmp, 'microsoft-dev-tunnel');
  fs.mkdirSync(setupDir, { recursive: true });
  const fresh = new Date().toISOString();
  fs.writeFileSync(path.join(setupDir, 'managed-tunnel.json'), JSON.stringify({
    version: 1,
    pid: process.pid,
    tunnel_id: 'ctm-repairaccess123',
    desired_running: true,
    access_mode: 'ctm_authenticated',
    access: { mode: 'ctm_authenticated', anonymous_connect: true, renewed_at: fresh },
    origin: 'https://repairaccess123-3456.usw2.devtunnels.ms',
    mobile_url: 'https://repairaccess123-3456.usw2.devtunnels.ms/m/',
    started_at: fresh,
    last_access_renewed_at: fresh,
    last_tunnel_renewed_at: fresh,
  }));
  const calls = [];
  const execFile = async (file, args) => {
    calls.push([file, args]);
    if (file === 'ps') return { stdout: 'devtunnel host ctm-repairaccess123 --host-header unchanged --origin-header unchanged\n', stderr: '' };
    if (args[0] === 'access' && args[1] === 'list') return { stdout: '{"accessControlEntries":[{"subjects":["anonymous"],"scopes":["connect"],"accessType":"allow"}]}\n', stderr: '' };
    return { stdout: '', stderr: '' };
  };
  const spawn = () => {
    throw new Error('running host should not be restarted');
  };

  const result = await checkMicrosoftDevTunnelAvailability({
    configDir: tmp,
    port: 3456,
    repairAccess: true,
    accessMode: 'ctm_authenticated',
    allowAnonymousAccess: true,
    execFile,
    spawn,
  });

  assert.equal(result.ok, true);
  assert.equal(result.recovered, false);
  assert.equal(result.reason, 'running');
  assert.equal(result.managed_tunnel.access.mode, 'ctm_authenticated');
  assert.equal(result.managed_tunnel.access.anonymous_connect, true);
  assert.equal(result.managed_tunnel.access.already_configured, true);
  assert.equal(calls.some(([, args]) => args.join(' ') === 'access reset ctm-repairaccess123 -p 3456 -j'), false);
  assert.equal(calls.some(([, args]) => args[0] === 'access' && args[1] === 'create'), false);
});

test('availability check renews stale running Microsoft tunnel and connect access without restarting host', async () => {
  const tmp = fs.mkdtempSync(path.join(tempRoot, 'ctm-devtunnel-renew-running-test-'));
  const setupDir = path.join(tmp, 'microsoft-dev-tunnel');
  fs.mkdirSync(setupDir, { recursive: true });
  const stale = new Date(Date.now() - 31 * 24 * 60 * 60 * 1000).toISOString();
  fs.writeFileSync(path.join(setupDir, 'managed-tunnel.json'), JSON.stringify({
    version: 1,
    pid: process.pid,
    tunnel_id: 'ctm-renew123',
    desired_running: true,
    access_mode: 'ctm_authenticated',
    access: { mode: 'ctm_authenticated', anonymous_connect: true, renewed_at: stale },
    origin: 'https://renew123-3456.usw2.devtunnels.ms',
    mobile_url: 'https://renew123-3456.usw2.devtunnels.ms/m/',
    started_at: stale,
    last_tunnel_renewed_at: stale,
    last_access_renewed_at: stale,
  }));
  const calls = [];
  const execFile = async (file, args) => {
    calls.push([file, args]);
    if (file === 'ps') return { stdout: 'devtunnel host ctm-renew123 --host-header unchanged --origin-header unchanged\n', stderr: '' };
    if (args.join(' ') === 'create ctm-renew123 --expiration 30d') {
      const err = new Error('Tunnel already exists.');
      err.stderr = 'Tunnel already exists.';
      throw err;
    }
    if (args.join(' ') === 'access list ctm-renew123 -p 3456 -j') {
      return { stdout: '{"accessControlEntries":[{"subjects":["anonymous"],"scopes":["connect"],"accessType":"allow"}]}\n', stderr: '' };
    }
    return { stdout: '{}\n', stderr: '' };
  };

  const result = await checkMicrosoftDevTunnelAvailability({
    configDir: tmp,
    port: 3456,
    execFile,
    spawn: () => {
      throw new Error('running host should not be restarted');
    },
  });

  assert.equal(result.ok, true);
  assert.equal(result.recovered, false);
  assert.equal(result.reason, 'running');
  assert.equal(calls.some(([, args]) => args.join(' ') === 'update ctm-renew123 --expiration 30d'), true);
  assert.equal(calls.some(([, args]) => args.join(' ') === 'access delete ctm-renew123 -p 3456 -i 0 -j'), true);
  assert.equal(calls.some(([, args]) => args.join(' ') === 'access create ctm-renew123 -p 3456 --anonymous --scopes connect -e 30d -j'), true);
  const state = loadManagedTunnelState({ configDir: tmp });
  assert.equal(state.tunnel_expiration, '30d');
  assert.equal(state.access_expiration, '30d');
  assert.ok(Date.parse(state.last_tunnel_renewed_at) > Date.parse(stale));
  assert.ok(Date.parse(state.last_access_renewed_at) > Date.parse(stale));
  assert.ok(state.next_tunnel_renewal_at);
  assert.ok(state.next_access_renewal_at);
});

test('availability check skips renewal CLI work when running Microsoft tunnel metadata is fresh', async () => {
  const tmp = fs.mkdtempSync(path.join(tempRoot, 'ctm-devtunnel-renew-fresh-test-'));
  const setupDir = path.join(tmp, 'microsoft-dev-tunnel');
  fs.mkdirSync(setupDir, { recursive: true });
  const fresh = new Date().toISOString();
  fs.writeFileSync(path.join(setupDir, 'managed-tunnel.json'), JSON.stringify({
    version: 1,
    pid: process.pid,
    tunnel_id: 'ctm-freshrenew123',
    desired_running: true,
    access_mode: 'ctm_authenticated',
    access: { mode: 'ctm_authenticated', anonymous_connect: true, renewed_at: fresh },
    origin: 'https://freshrenew123-3456.usw2.devtunnels.ms',
    mobile_url: 'https://freshrenew123-3456.usw2.devtunnels.ms/m/',
    started_at: fresh,
    last_tunnel_renewed_at: fresh,
    last_access_renewed_at: fresh,
  }));
  const calls = [];
  const execFile = async (file, args) => {
    calls.push([file, args]);
    if (file === 'ps') return { stdout: 'devtunnel host ctm-freshrenew123 --host-header unchanged --origin-header unchanged\n', stderr: '' };
    // On linux, planKeepAwake probes `which systemd-inhibit` (platform
    // keep-awake detection) — legitimate non-renewal work, answered here so
    // the guarantee below stays platform-independent.
    if (file === 'which') return { stdout: '/usr/bin/systemd-inhibit\n', stderr: '' };
    throw new Error(`unexpected CLI call: ${file} ${args.join(' ')}`);
  };

  const result = await checkMicrosoftDevTunnelAvailability({
    configDir: tmp,
    port: 3456,
    execFile,
    spawn: () => {
      throw new Error('running host should not be restarted');
    },
  });

  assert.equal(result.ok, true);
  assert.equal(result.reason, 'running');
  assert.ok(calls.length >= 1);
  // The renewal-skip guarantee: fresh metadata must produce NO devtunnel CLI
  // work — only process liveness (`ps`) and the platform keep-awake probe
  // (`which`, linux) are allowed.
  assert.equal(calls.every(([file]) => file === 'ps' || file === 'which'), true);
  assert.equal(calls.some(([file]) => file === 'devtunnel'), false);
});

test('availability credential sentinel preserves a reachable host while management login is at risk', async () => {
  const tmp = fs.mkdtempSync(path.join(tempRoot, 'ctm-devtunnel-credential-risk-test-'));
  const setupDir = path.join(tmp, 'microsoft-dev-tunnel');
  fs.mkdirSync(setupDir, { recursive: true });
  const fresh = new Date().toISOString();
  fs.writeFileSync(path.join(setupDir, 'managed-tunnel.json'), JSON.stringify({
    version: 1,
    pid: process.pid,
    tunnel_id: 'ctm-credentialrisk123',
    desired_running: true,
    access_mode: 'ctm_authenticated',
    access: { mode: 'ctm_authenticated', anonymous_connect: true, renewed_at: fresh },
    origin: 'https://credentialrisk123-3456.usw2.devtunnels.ms',
    mobile_url: 'https://credentialrisk123-3456.usw2.devtunnels.ms/m/',
    started_at: fresh,
    last_tunnel_renewed_at: fresh,
    last_access_renewed_at: fresh,
  }));
  fs.writeFileSync(path.join(setupDir, 'login-process.json'), JSON.stringify({
    version: 1,
    provider: 'github',
    provider_label: 'GitHub',
    signed_in: true,
    account: { display: 'ExampleUser' },
  }));
  const calls = [];
  const result = await checkMicrosoftDevTunnelAvailability({
    configDir: tmp,
    port: 3456,
    checkCredential: true,
    execFile: async (file, args) => {
      calls.push([file, args]);
      if (file === 'ps') return { stdout: 'devtunnel host ctm-credentialrisk123 --host-header unchanged --origin-header unchanged\n', stderr: '' };
      if (args.join(' ') === 'user show') {
        const err = new Error('GitHub token refresh failed.');
        err.stderr = 'GitHub token refresh failed.';
        throw err;
      }
      throw new Error(`unexpected CLI mutation: ${args.join(' ')}`);
    },
  });

  assert.equal(result.ok, true, 'a still-running host remains usable after management credential expiry');
  assert.equal(result.managed_tunnel.running, true);
  assert.equal(result.managed_tunnel.management_state, 'at_risk');
  assert.equal(result.managed_tunnel.management_at_risk, true);
  assert.equal(result.managed_tunnel.login.provider, 'github');
  assert.equal(calls.some(([, args]) => ['create', 'update', 'access', 'host'].includes(args[0])), false);
});

test('availability credential sentinel respects its scheduled check interval', async () => {
  const tmp = fs.mkdtempSync(path.join(tempRoot, 'ctm-devtunnel-credential-interval-test-'));
  const setupDir = path.join(tmp, 'microsoft-dev-tunnel');
  fs.mkdirSync(setupDir, { recursive: true });
  const fresh = new Date().toISOString();
  fs.writeFileSync(path.join(setupDir, 'managed-tunnel.json'), JSON.stringify({
    version: 1,
    pid: process.pid,
    tunnel_id: 'ctm-credentialinterval123',
    desired_running: true,
    access_mode: 'ctm_authenticated',
    access: { mode: 'ctm_authenticated', anonymous_connect: true, renewed_at: fresh },
    origin: 'https://credentialinterval123-3456.usw2.devtunnels.ms',
    last_tunnel_renewed_at: fresh,
    last_access_renewed_at: fresh,
  }));
  fs.writeFileSync(path.join(setupDir, 'login-process.json'), JSON.stringify({
    version: 1,
    provider: 'microsoft',
    provider_label: 'Microsoft',
    signed_in: true,
    login_checked_at: fresh,
  }));
  const calls = [];
  const result = await checkMicrosoftDevTunnelAvailability({
    configDir: tmp,
    checkCredential: true,
    checkCredentialIfDue: true,
    credentialCheckIntervalMs: 6 * 60 * 60 * 1000,
    execFile: async (file, args) => {
      calls.push([file, args]);
      if (file === 'ps') return { stdout: 'devtunnel host ctm-credentialinterval123 --host-header unchanged --origin-header unchanged\n', stderr: '' };
      throw new Error(`credential probe was not due: ${args.join(' ')}`);
    },
  });
  assert.equal(result.ok, true);
  assert.equal(calls.some(([, args]) => args.join(' ') === 'user show'), false);
});

test('availability defers overdue management mutations until the same provider is reauthenticated', async () => {
  const tmp = fs.mkdtempSync(path.join(tempRoot, 'ctm-devtunnel-credential-renewal-test-'));
  const setupDir = path.join(tmp, 'microsoft-dev-tunnel');
  fs.mkdirSync(setupDir, { recursive: true });
  const stale = new Date(Date.now() - 31 * 24 * 60 * 60 * 1000).toISOString();
  fs.writeFileSync(path.join(setupDir, 'managed-tunnel.json'), JSON.stringify({
    version: 1,
    pid: process.pid,
    tunnel_id: 'ctm-credentialrenewal123',
    desired_running: true,
    access_mode: 'ctm_authenticated',
    access: { mode: 'ctm_authenticated', anonymous_connect: true, renewed_at: stale },
    origin: 'https://credentialrenewal123-3456.usw2.devtunnels.ms',
    last_tunnel_renewed_at: stale,
    last_access_renewed_at: stale,
  }));
  fs.writeFileSync(path.join(setupDir, 'login-process.json'), JSON.stringify({
    version: 1,
    provider: 'github',
    provider_label: 'GitHub',
    signed_in: true,
  }));
  const calls = [];
  const result = await checkMicrosoftDevTunnelAvailability({
    configDir: tmp,
    checkCredential: true,
    execFile: async (file, args) => {
      calls.push([file, args]);
      if (file === 'ps') return { stdout: 'devtunnel host ctm-credentialrenewal123 --host-header unchanged --origin-header unchanged\n', stderr: '' };
      if (args.join(' ') === 'user show') {
        const err = new Error('GitHub token refresh failed.');
        err.stderr = 'GitHub token refresh failed.';
        throw err;
      }
      throw new Error(`management mutation must wait for login: ${args.join(' ')}`);
    },
  });
  assert.equal(result.ok, true);
  assert.equal(result.reason, 'running_management_at_risk');
  assert.equal(result.managed_tunnel.management_state, 'at_risk');
  assert.equal(result.managed_tunnel.renewal_blocked_by_login, true);
  assert.equal(loadManagedTunnelState({ configDir: tmp }).renewal_blocked_by_login, true);
  assert.equal(calls.some(([, args]) => ['create', 'update', 'access'].includes(args[0])), false);
});

test('availability check treats explicitly private tunnel auth gate as healthy', async () => {
  const tmp = fs.mkdtempSync(path.join(tempRoot, 'ctm-devtunnel-private-gate-test-'));
  const setupDir = path.join(tmp, 'microsoft-dev-tunnel');
  fs.mkdirSync(setupDir, { recursive: true });
  fs.writeFileSync(path.join(setupDir, 'managed-tunnel.json'), JSON.stringify({
    version: 1,
    pid: process.pid,
    tunnel_id: 'ctm-privategate123',
    desired_running: true,
    origin: 'https://privategate123-3456.usw2.devtunnels.ms',
    mobile_url: 'https://privategate123-3456.usw2.devtunnels.ms/m/',
  }));
  const calls = [];
  const execFile = async (file, args) => {
    calls.push([file, args]);
    if (file === 'ps') return { stdout: 'devtunnel host ctm-privategate123 --host-header unchanged --origin-header unchanged\n', stderr: '' };
    if (args[0] === 'access' && args[1] === 'list') return { stdout: '{"accessControlEntries":[]}\n', stderr: '' };
    return { stdout: '', stderr: '' };
  };

  const result = await checkMicrosoftDevTunnelAvailability({
    configDir: tmp,
    port: 3456,
    accessMode: 'private_microsoft',
    allowPrivateAccess: true,
    repairAccess: true,
    verifyPublicAccess: true,
    execFile,
    spawn: () => {
      throw new Error('private auth gate should not restart a healthy host');
    },
    fetch: async () => ({
      status: 401,
      statusText: 'Unauthorized',
      headers: { get: (name) => name.toLowerCase() === 'www-authenticate' ? 'tunnel' : '' },
      body: { cancel() {} },
    }),
  });

  assert.equal(result.ok, true);
  assert.equal(result.recovered, false);
  assert.equal(result.reason, 'private_tunnel_auth_required');
  assert.equal(result.managed_tunnel.public_probe.blocked_by_tunnel_auth, true);
  assert.equal(calls.some(([, args]) => args[0] === 'host'), false);
});

test('availability check reports tunnel auth gate as unexpected for CTM-authenticated mode (anonymous opt-in)', async () => {
  const tmp = fs.mkdtempSync(path.join(tempRoot, 'ctm-devtunnel-ctm-gate-test-'));
  const setupDir = path.join(tmp, 'microsoft-dev-tunnel');
  fs.mkdirSync(setupDir, { recursive: true });
  fs.writeFileSync(path.join(setupDir, 'managed-tunnel.json'), JSON.stringify({
    version: 1,
    pid: process.pid,
    tunnel_id: 'ctm-ctmgate123',
    desired_running: true,
    access_mode: 'ctm_authenticated',
    access: { mode: 'ctm_authenticated', anonymous_connect: true },
    origin: 'https://ctmgate123-3456.usw2.devtunnels.ms',
    mobile_url: 'https://ctmgate123-3456.usw2.devtunnels.ms/m/',
  }));
  const calls = [];
  const execFile = async (file, args) => {
    calls.push([file, args]);
    if (file === 'ps') return { stdout: 'devtunnel host ctm-ctmgate123 --host-header unchanged --origin-header unchanged\n', stderr: '' };
    if (args[0] === 'access' && args[1] === 'list') return { stdout: '{"accessControlEntries":[{"subjects":["anonymous"],"scopes":["connect"],"accessType":"allow"}]}\n', stderr: '' };
    return { stdout: '', stderr: '' };
  };

  const result = await checkMicrosoftDevTunnelAvailability({
    configDir: tmp,
    port: 3456,
    repairAccess: true,
    verifyPublicAccess: true,
    allowAnonymousAccess: true,
    execFile,
    spawn: () => {
      throw new Error('unexpected gate should not restart before reporting the mismatch');
    },
    fetch: async () => ({
      status: 401,
      statusText: 'Unauthorized',
      headers: { get: (name) => name.toLowerCase() === 'www-authenticate' ? 'tunnel' : '' },
      body: { cancel() {} },
    }),
  });

  assert.equal(result.ok, false);
  assert.equal(result.reason, 'unexpected_tunnel_auth_gate');
  assert.equal(result.managed_tunnel.access.mode, 'ctm_authenticated');
  assert.equal(calls.some(([, args]) => args[0] === 'host'), false);
  assert.equal(loadManagedTunnelState({ configDir: tmp }).public_probe.blocked_by_tunnel_auth, true,
    'strict public reachability evidence must survive health polling and restart');
});

test('availability check restarts stale running host when public probe cannot reach CTM', async () => {
  const tmp = fs.mkdtempSync(path.join(tempRoot, 'ctm-devtunnel-stale-public-test-'));
  const setupDir = path.join(tmp, 'microsoft-dev-tunnel');
  fs.mkdirSync(setupDir, { recursive: true });
  fs.writeFileSync(path.join(setupDir, 'managed-tunnel.json'), JSON.stringify({
    version: 1,
    pid: process.pid,
    tunnel_id: 'ctm-stalepublic123',
    desired_running: true,
    origin: 'https://stalepublic123-3456.usw2.devtunnels.ms',
    mobile_url: 'https://stalepublic123-3456.usw2.devtunnels.ms/m/',
  }));
  const calls = [];
  const kills = [];
  let killed = false;
  const execFile = async (file, args) => {
    calls.push([file, args]);
    if (file === 'pgrep') return { stdout: killed ? '' : `${process.pid}\n`, stderr: '' };
    if (file === 'ps' && args[0] === '-o') {
      return { stdout: killed
        ? ''
        : `${process.pid} 1 00:00:05 devtunnel host ctm-stalepublic123 --host-header unchanged --origin-header unchanged\n`, stderr: '' };
    }
    if (file === 'ps') {
      return {
        stdout: killed
          ? ''
          : 'devtunnel host ctm-stalepublic123 --host-header unchanged --origin-header unchanged\n',
        stderr: '',
      };
    }
    if (args[0] === 'user' && args[1] === 'show') return { stdout: 'Logged in as owner@example.com\n', stderr: '' };
    if (args[0] === 'access' && args[1] === 'list') {
      return { stdout: '{"accessControlEntries":[{"type":"Anonymous","scopes":["connect"]}]}\n', stderr: '' };
    }
    return { stdout: '', stderr: '' };
  };
  const spawn = (file, args) => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.pid = 56789;
    calls.push([file, args]);
    process.nextTick(() => {
      child.stdout.emit('data', 'Connect via browser: https://stalepublic123-3456.usw2.devtunnels.ms\n');
    });
    return child;
  };

  const result = await checkMicrosoftDevTunnelAvailability({
    configDir: tmp,
    port: 3456,
    repairAccess: true,
    verifyPublicAccess: true,
    probeRetryDelayMs: 0, // keep the test fast; the retry budget is exhausted by a persistent 404
    execFile,
    spawn,
    kill: (pid, signal) => {
      kills.push([pid, signal]);
      killed = true;
    },
    fetch: async () => ({
      status: 404,
      statusText: 'Not Found',
      headers: { get: () => '' },
      body: { cancel() {} },
    }),
  });

  assert.equal(result.ok, true);
  assert.equal(result.recovered, true);
  assert.equal(result.reason, 'public_probe_restarted');
  assert.deepEqual(kills, [[-process.pid, 'SIGTERM']]);
  assert.ok(calls.some(([, args]) => args[0] === 'host' && args[1] === 'ctm-stalepublic123.usw2'));
  const state = loadManagedTunnelState({ configDir: tmp });
  assert.equal(state.pid, 56789);
});

test('availability check does NOT restart a live host when the probe failure is transient (no URL flip)', async () => {
  // Regression for the frequent phone-URL-change bug: a still-alive host that briefly can't be
  // reached (wake/relay blip) must NOT be force-restarted — that restart can land the tunnel on a
  // different MS relay cluster and change the public URL, forcing every phone to re-pair. The probe
  // is retried; once it recovers on the SAME url, the host is left untouched.
  const tmp = fs.mkdtempSync(path.join(tempRoot, 'ctm-devtunnel-transient-test-'));
  const setupDir = path.join(tmp, 'microsoft-dev-tunnel');
  fs.mkdirSync(setupDir, { recursive: true });
  fs.writeFileSync(path.join(setupDir, 'managed-tunnel.json'), JSON.stringify({
    version: 1,
    pid: process.pid,
    tunnel_id: 'ctm-transient123',
    desired_running: true,
    origin: 'https://transient123-3456.usw2.devtunnels.ms',
    mobile_url: 'https://transient123-3456.usw2.devtunnels.ms/m/',
  }));
  const kills = [];
  let probes = 0;
  const execFile = async (file, args) => {
    if (file === 'ps') {
      return {
        stdout: 'devtunnel host ctm-transient123 --host-header unchanged --origin-header unchanged\n',
        stderr: '',
      };
    }
    if (args[0] === 'user' && args[1] === 'show') return { stdout: 'Logged in as owner@example.com\n', stderr: '' };
    if (args[0] === 'access' && args[1] === 'list') {
      return { stdout: '{"accessControlEntries":[{"type":"Anonymous","scopes":["connect"]}]}\n', stderr: '' };
    }
    return { stdout: '', stderr: '' };
  };

  const result = await checkMicrosoftDevTunnelAvailability({
    configDir: tmp,
    port: 3456,
    repairAccess: true,
    verifyPublicAccess: true,
    probeRetryDelayMs: 0,
    execFile,
    spawn: () => { throw new Error('host must not be restarted on a transient probe failure'); },
    kill: (pid, signal) => { kills.push([pid, signal]); },
    fetch: async () => {
      probes += 1;
      if (probes < 2) throw new Error('transient network blip'); // first attempt fails…
      return { status: 200, statusText: 'OK', headers: { get: () => '' }, body: { cancel() {} } }; // …then recovers on the SAME url
    },
  });

  assert.equal(result.ok, true);
  assert.equal(result.recovered, false, 'no restart needed — host self-healed');
  assert.equal(result.reason, 'running');
  assert.deepEqual(kills, [], 'the live host was not killed');
  assert.ok(probes >= 2, 'the probe was retried past the transient failure');
  const state = loadManagedTunnelState({ configDir: tmp });
  assert.equal(state.pid, process.pid, 'host pid unchanged → public URL unchanged → no re-pair');
});

// --- Dev Tunnels edge 429 quota truth: a SYNTHETIC sample of the edge header set -----
// The Dev Tunnels edge can answer the watchdog's public probe with HTTP 429 and a rate-limit header
// set; the old code filed it as unexpected_http_status and SIGTERM'd a healthy host, then failed its restore.

const SAMPLE_EDGE_429_HEADERS = {
  'ratelimit-limit': 'HttpRequestRatePerPort:600/m',
  'ratelimit-remaining': 'HttpRequestRatePerPort:599',
  'ratelimit-reset': 'HttpRequestRatePerPort:30s',
  'x-ms-ratelimit-retry-after': '3600',
  'x-ms-ratelimit-limit': '0',
  'x-ms-ratelimit-remaining': '0',
  'x-ms-ratelimit-used': '0',
  'x-ms-ratelimit-reset': '1772000000',
};

test('parseTunnelEdgeRateLimit reads an edge 429 header set (Headers and plain object)', () => {
  const nowMs = Date.parse('2026-04-01T00:00:00Z');
  // Plain object form. The 1 h window is under the 7-day cap → clamped:false.
  assert.deepEqual(parseTunnelEdgeRateLimit(SAMPLE_EDGE_429_HEADERS, nowMs), {
    kind: 'account_quota',
    retry_after_ms: 3600000,
    blocked_until: '2026-04-01T01:00:00.000Z', // x-ms-ratelimit-retry-after wins over reset
    limiter: 'x-ms-ratelimit',
    clamped: false,
  });
  // Fetch Headers form.
  const headers = new Headers(SAMPLE_EDGE_429_HEADERS);
  assert.deepEqual(parseTunnelEdgeRateLimit(headers, nowMs), {
    kind: 'account_quota',
    retry_after_ms: 3600000,
    blocked_until: '2026-04-01T01:00:00.000Z',
    limiter: 'x-ms-ratelimit',
    clamped: false,
  });
});

test('parseTunnelEdgeRateLimit honors Retry-After precedence, HTTP-dates, per-port limits, and defaults', () => {
  const nowMs = Date.parse('2026-04-01T00:00:00Z');
  // Retry-After (delay-seconds) wins over every x-ms header.
  assert.deepEqual(parseTunnelEdgeRateLimit({ ...SAMPLE_EDGE_429_HEADERS, 'Retry-After': '120' }, nowMs), {
    kind: 'account_quota',
    retry_after_ms: 120000,
    blocked_until: '2026-04-01T00:02:00.000Z',
    limiter: 'x-ms-ratelimit',
    clamped: false,
  });
  // Retry-After as an HTTP-date (RFC 9110) — kept WITHIN the 7-day cap so this
  // asserts date parsing itself; the clamp battery below covers the over-cap date.
  const httpDate = 'Fri, 03 Apr 2026 07:28:00 GMT';
  const byDate = parseTunnelEdgeRateLimit({ ...SAMPLE_EDGE_429_HEADERS, 'Retry-After': httpDate }, nowMs);
  assert.equal(byDate.blocked_until, '2026-04-03T07:28:00.000Z');
  assert.equal(byDate.retry_after_ms, Date.parse(httpDate) - nowMs);
  assert.equal(byDate.clamped, false);
  // The same HTTP-date form beyond the cap clamps identically to the delay-seconds form.
  const farDate = parseTunnelEdgeRateLimit({ 'Retry-After': 'Wed, 21 Oct 2026 07:28:00 GMT' }, nowMs);
  assert.equal(farDate.clamped, true);
  assert.equal(farDate.blocked_until, new Date(nowMs + EDGE_BLOCK_MAX_MS).toISOString());
  // Per-port request-rate exhaustion with no x-ms headers: kind request_rate, "<name>:<n>s" reset.
  assert.deepEqual(parseTunnelEdgeRateLimit({
    'ratelimit-remaining': 'HttpRequestRatePerPort:0',
    'ratelimit-reset': 'HttpRequestRatePerPort:7s',
  }, nowMs), {
    kind: 'request_rate',
    retry_after_ms: 7000,
    blocked_until: '2026-04-01T00:00:07.000Z',
    limiter: 'HttpRequestRatePerPort',
    clamped: false,
  });
  // No headers at all: the default 60 s wait and an unknown limiter.
  assert.deepEqual(parseTunnelEdgeRateLimit({}, nowMs), {
    kind: 'unknown',
    retry_after_ms: 60000,
    blocked_until: '2026-04-01T00:01:00.000Z',
    limiter: 'unknown',
    clamped: false,
  });
});

test('microsoftDevTunnelProbeDiagnosis classifies 429 as tunnel_quota_blocked with an edge block', () => {
  const nowMs = Date.parse('2026-04-01T00:00:00Z');
  const diagnosis = microsoftDevTunnelProbeDiagnosis(429, '', '', SAMPLE_EDGE_429_HEADERS, nowMs);
  assert.equal(diagnosis.diagnosis, 'tunnel_quota_blocked');
  assert.equal(diagnosis.blocked_by_tunnel_auth, false);
  assert.equal(diagnosis.ctm_reachable, false);
  assert.equal(diagnosis.edge_block.kind, 'account_quota');
  assert.match(diagnosis.message, /HTTP 429.*2026-04-01T01:00:00\.000Z/);
});

test('probeMicrosoftDevTunnelPublicAccess carries edge_block and probeWithRetries never retries a 429', async () => {
  const probe = await probeMicrosoftDevTunnelPublicAccess(
    { managed_tunnel: { origin: 'https://quota123-3456.usw2.devtunnels.ms' } },
    {
      now: () => Date.parse('2026-04-01T00:00:00Z'),
      fetch: async () => ({
        status: 429,
        statusText: 'Too Many Requests',
        headers: new Headers(SAMPLE_EDGE_429_HEADERS),
        body: { cancel() {} },
      }),
    }
  );
  assert.equal(probe.diagnosis, 'tunnel_quota_blocked');
  assert.equal(probe.edge_block.kind, 'account_quota');
  assert.equal(probe.edge_block.blocked_until, '2026-04-01T01:00:00.000Z');

  let calls = 0;
  const notRetried = await probeMicrosoftDevTunnelPublicAccessWithRetries(
    { managed_tunnel: { origin: 'https://quota123-3456.usw2.devtunnels.ms' } },
    {
      probeRetries: 4,
      probeRetryDelayMs: 0,
      fetch: async () => {
        calls += 1;
        return {
          status: 429,
          statusText: 'Too Many Requests',
          headers: { get: (name) => (name in SAMPLE_EDGE_429_HEADERS ? SAMPLE_EDGE_429_HEADERS[name] : '') },
          body: { cancel() {} },
        };
      },
    }
  );
  assert.equal(notRetried.probe_attempts, 1, 'an edge 429 is conclusive — retrying only burns the same quota');
  assert.equal(calls, 1);
});

function writeManagedTunnelState(tmp, fields = {}) {
  const setupDir = path.join(tmp, 'microsoft-dev-tunnel');
  fs.mkdirSync(setupDir, { recursive: true });
  fs.writeFileSync(path.join(setupDir, 'managed-tunnel.json'), JSON.stringify({
    version: 1,
    pid: process.pid,
    tunnel_id: 'ctm-quota123',
    desired_running: true,
    origin: 'https://quota123-3456.usw2.devtunnels.ms',
    mobile_url: 'https://quota123-3456.usw2.devtunnels.ms/m/',
    ...fields,
  }));
}

// (devtunnel quota design): the `devtunnel limits -j` output shape
// (userName redacted in the fixture — it must never appear in the parsed result).
const SAMPLE_LIMITS_JSON = JSON.stringify({
  userName: 'redacted@example.com',
  provider: 'Microsoft',
  name: 'BandwidthPerUser',
  current: '2.5 GB (150%)',
  limit: '2.5 GB',
  resetsAfter: '2026-04-01 9:15 AM',
  description: 'User Bandwidth Consumption',
}, null, 2);
// The fixture above names a local-time reset instant; keep the two in step.
const SAMPLE_RESETS_ISO = new Date(2026, 3, 1, 9, 15).toISOString();

test('parseDevtunnelLimits parses the account meter (object, array, prefixed text)', () => {
  const parsed = parseDevtunnelLimits(SAMPLE_LIMITS_JSON, Date.parse('2026-04-01T00:00:00Z'));
  assert.equal(parsed.name, 'BandwidthPerUser');
  assert.equal(parsed.percent, 150);
  assert.equal(parsed.used_text, '2.5 GB');
  assert.equal(parsed.limit_text, '2.5 GB');
  assert.equal(parsed.resets_at, SAMPLE_RESETS_ISO);
  assert.equal(parsed.checked_at, '2026-04-01T00:00:00.000Z');
  // Privacy: the account identity is never copied into the result.
  assert.equal('userName' in parsed, false);
  assert.equal('provider' in parsed, false);

  // Array form containing the meter plus an unrelated entry is picked out by name.
  const arrayForm = parseDevtunnelLimits(JSON.stringify([{ name: 'Other' }, JSON.parse(SAMPLE_LIMITS_JSON)]));
  assert.equal(arrayForm.name, 'BandwidthPerUser');
  assert.equal(arrayForm.percent, 150);

  // A human prefix line before the JSON is ignored.
  const prefixed = parseDevtunnelLimits(`Logged in as x using Microsoft.\n\n${SAMPLE_LIMITS_JSON}`);
  assert.equal(prefixed.percent, 150);
  assert.equal(prefixed.resets_at, SAMPLE_RESETS_ISO);

  // Unparseable / no meter → null, never a throw.
  assert.equal(parseDevtunnelLimits('garbage'), null);
  assert.equal(parseDevtunnelLimits('{"name":"Other"}'), null);
  assert.equal(parseDevtunnelLimits(''), null);
});

test('readMicrosoftAccountLimits runs `devtunnel limits -j` and returns the parsed meter', async () => {
  const calls = [];
  const execFile = async (file, args) => {
    calls.push([file, args]);
    if (args.join(' ') === 'limits -j') return { stdout: SAMPLE_LIMITS_JSON, stderr: '' };
    throw new Error(`unexpected CLI call: ${args.join(' ')}`);
  };
  const limits = await readMicrosoftAccountLimits({ execFile, now: () => Date.parse('2026-04-01T00:00:00Z') });
  assert.deepEqual(calls, [['devtunnel', ['limits', '-j']]]);
  assert.equal(limits.percent, 150);
  assert.equal(limits.resets_at, SAMPLE_RESETS_ISO);

  // An execFile failure is swallowed — a limits read is best-effort telemetry.
  const failing = await readMicrosoftAccountLimits({ execFile: async () => { throw new Error('boom'); } });
  assert.equal(failing, null);
});

function writeLoginState(tmp, fields = {}) {
  const setupDir = path.join(tmp, 'microsoft-dev-tunnel');
  fs.mkdirSync(setupDir, { recursive: true });
  fs.writeFileSync(path.join(setupDir, 'login-process.json'), JSON.stringify({
    version: 1,
    provider: 'microsoft',
    provider_label: 'Microsoft',
    signed_in: true,
    ...fields,
  }));
}

test('availability check reads the account meter once, then respects the 30 min interval', async () => {
  const tmp = fs.mkdtempSync(path.join(tempRoot, 'ctm-devtunnel-account-limits-test-'));
  writeManagedTunnelState(tmp);
  writeLoginState(tmp);
  const limitsCalls = [];
  const execFile = async (file, args) => {
    if (file === 'ps') return { stdout: 'devtunnel host ctm-quota123 --host-header unchanged --origin-header unchanged\n', stderr: '' };
    if (args[0] === 'user' && args[1] === 'show') return { stdout: 'Logged in as owner@example.com\n', stderr: '' };
    if (args.join(' ') === 'limits -j') { limitsCalls.push(Date.now()); return { stdout: SAMPLE_LIMITS_JSON, stderr: '' }; }
    return { stdout: '', stderr: '' };
  };

  const T0 = Date.parse('2026-04-01T00:00:00Z');
  const first = await checkMicrosoftDevTunnelAvailability({ configDir: tmp, port: 3456, now: () => T0, execFile });
  assert.equal(first.ok, true);
  assert.equal(limitsCalls.length, 1, 'the first tick reads the account meter exactly once');
  const persisted = loadManagedTunnelState({ configDir: tmp });
  assert.equal(persisted.account_limits.percent, 150, 'the meter is persisted');
  assert.equal(persisted.account_limits.checked_at, new Date(T0).toISOString());
  assert.equal(ACCOUNT_LIMITS_CHECK_INTERVAL_MS, 30 * 60_000);

  // 10 min later — inside the 30 min interval — no new read.
  await checkMicrosoftDevTunnelAvailability({ configDir: tmp, port: 3456, now: () => T0 + 10 * 60_000, execFile });
  assert.equal(limitsCalls.length, 1, 'a tick inside the interval does not re-read the meter');

  // 31 min later — the interval elapsed — read again.
  await checkMicrosoftDevTunnelAvailability({ configDir: tmp, port: 3456, now: () => T0 + 31 * 60_000, execFile });
  assert.equal(limitsCalls.length, 2, 'a tick past the interval re-reads the meter');

  // An execFile error on the limits read leaves persisted state unchanged and never throws.
  const tmpErr = fs.mkdtempSync(path.join(tempRoot, 'ctm-devtunnel-account-limits-err-test-'));
  writeManagedTunnelState(tmpErr);
  writeLoginState(tmpErr);
  const result = await checkMicrosoftDevTunnelAvailability({
    configDir: tmpErr,
    port: 3456,
    now: () => T0,
    execFile: async (file, args) => {
      if (file === 'ps') return { stdout: 'devtunnel host ctm-quota123 --host-header unchanged --origin-header unchanged\n', stderr: '' };
      if (args[0] === 'user' && args[1] === 'show') return { stdout: 'Logged in as owner@example.com\n', stderr: '' };
      if (args.join(' ') === 'limits -j') throw Object.assign(new Error('limits failed'), { stderr: 'Command failed: devtunnel limits -j' });
      return { stdout: '', stderr: '' };
    },
  });
  assert.equal(result.ok, true, 'a failed limits read does not throw');
  assert.equal(loadManagedTunnelState({ configDir: tmpErr }).account_limits || null, null, 'no meter persisted on failure');
});

test('availability check holds restores while the account quota is spent', async () => {
  const tmp = fs.mkdtempSync(path.join(tempRoot, 'ctm-devtunnel-account-block-test-'));
  const resetsAt = new Date(Date.now() + 3 * 24 * 60 * 60 * 1000).toISOString();
  // Host is DEAD (pid 1 is not a devtunnel host) → the restore path is what must be gated.
  writeManagedTunnelState(tmp, {
    pid: 1,
    account_limits: { name: 'BandwidthPerUser', percent: 150, used_text: '2.5 GB', limit_text: '2.5 GB', resets_at: resetsAt, checked_at: new Date().toISOString() },
  });
  writeLoginState(tmp);
  const calls = [];
  const result = await checkMicrosoftDevTunnelAvailability({
    configDir: tmp,
    port: 3456,
    execFile: async (file, args) => {
      calls.push([file, args]);
      if (file === 'ps') return { stdout: '', stderr: '' };
      if (args[0] === 'user' && args[1] === 'show') return { stdout: 'Logged in as owner@example.com\n', stderr: '' };
      return { stdout: '', stderr: '' };
    },
    spawn: () => { throw new Error('a spent account quota must never restart the host'); },
  });

  assert.equal(result.ok, false);
  assert.equal(result.reason, 'tunnel_quota_blocked');
  assert.equal(result.quota_source, 'account_limits');
  assert.equal(result.retry_at, resetsAt);
  assert.equal(calls.some(([, args]) => args[0] === 'host'), false, 'no devtunnel host start while blocked');
  assert.equal(calls.some(([, args]) => args[0] === 'create'), false, 'no tunnel create while blocked');
});

test('the account-quota gate no longer applies once its reset instant is in the past', async () => {
  const tmp = fs.mkdtempSync(path.join(tempRoot, 'ctm-devtunnel-account-reset-test-'));
  writeManagedTunnelState(tmp, {
    pid: 0,
    account_limits: { name: 'BandwidthPerUser', percent: 150, used_text: '2.5 GB', limit_text: '2.5 GB', resets_at: new Date(Date.now() - 60_000).toISOString(), checked_at: new Date().toISOString() },
  });
  writeLoginState(tmp);
  const execFile = async (file, args) => {
    if (file === 'ps') return { stdout: '', stderr: '' };
    if (args[0] === 'user' && args[1] === 'show') return { stdout: 'Logged in as owner@example.com\n', stderr: '' };
    return { stdout: '', stderr: '' };
  };
  const spawn = () => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.pid = 64321;
    process.nextTick(() => child.stdout.emit('data', 'Connect via browser: https://quota123-3456.usw2.devtunnels.ms\n'));
    return child;
  };
  const result = await checkMicrosoftDevTunnelAvailability({ configDir: tmp, port: 3456, execFile, spawn });
  assert.notEqual(result.reason, 'tunnel_quota_blocked', 'an elapsed reset no longer gates the restore');
});

test('availability check never kills a live host for an edge 429 (tunnel_quota_blocked)', async () => {
  const tmp = fs.mkdtempSync(path.join(tempRoot, 'ctm-devtunnel-edge-429-test-'));
  writeManagedTunnelState(tmp);
  const calls = [];
  const kills = [];
  let probes = 0;
  const execFile = async (file, args) => {
    calls.push([file, args]);
    if (file === 'ps') return { stdout: 'devtunnel host ctm-quota123 --host-header unchanged --origin-header unchanged\n', stderr: '' };
    if (args[0] === 'user' && args[1] === 'show') return { stdout: 'Logged in as owner@example.com\n', stderr: '' };
    if (args[0] === 'access' && args[1] === 'list') {
      return { stdout: '{"accessControlEntries":[{"type":"Anonymous","scopes":["connect"]}]}\n', stderr: '' };
    }
    return { stdout: '', stderr: '' };
  };

  const result = await checkMicrosoftDevTunnelAvailability({
    configDir: tmp,
    port: 3456,
    now: () => Date.parse('2026-04-01T00:00:00Z'),
    repairAccess: true,
    verifyPublicAccess: true,
    probeRetryDelayMs: 0,
    execFile,
    spawn: () => {
      throw new Error('an edge 429 must never restart the host');
    },
    kill: (pid, signal) => { kills.push([pid, signal]); },
    fetch: async () => {
      probes += 1;
      return {
        status: 429,
        statusText: 'Too Many Requests',
        headers: { get: (name) => (name in SAMPLE_EDGE_429_HEADERS ? SAMPLE_EDGE_429_HEADERS[name] : '') },
        body: { cancel() {} },
      };
    },
  });

  assert.equal(result.ok, false);
  assert.equal(result.recovered, false);
  assert.equal(result.reason, 'tunnel_quota_blocked');
  assert.equal(result.edge_block.kind, 'account_quota');
  assert.equal(result.edge_block.blocked_until, '2026-04-01T01:00:00.000Z');
  assert.ok(result.edge_block.observed_at, 'the persisted block records when it was observed');
  assert.deepEqual(kills, [], 'the live host was NOT killed for an edge block');
  assert.equal(calls.some(([, args]) => args[0] === 'host'), false, 'no devtunnel host start was attempted');
  assert.equal(probes, 1, 'the 429 probe is conclusive — no retries');
  const state = loadManagedTunnelState({ configDir: tmp });
  assert.equal(state.edge_block.kind, 'account_quota');
  assert.equal(state.edge_block.blocked_until, '2026-04-01T01:00:00.000Z');
  assert.equal(state.public_probe.diagnosis, 'tunnel_quota_blocked');
  assert.equal(state.pid, process.pid, 'host pid unchanged → public URL unchanged → no re-pair');
});

test('availability check skips the public probe entirely while the edge block is in the future', async () => {
  const tmp = fs.mkdtempSync(path.join(tempRoot, 'ctm-devtunnel-edge-skip-test-'));
  const blockedUntil = new Date(Date.now() + 60 * 60 * 1000).toISOString();
  writeManagedTunnelState(tmp, {
    edge_block: { kind: 'account_quota', blocked_until: blockedUntil, retry_after_ms: 3600000, limiter: 'x-ms-ratelimit', observed_at: new Date().toISOString() },
  });
  const calls = [];
  const execFile = async (file, args) => {
    calls.push([file, args]);
    if (file === 'ps') return { stdout: 'devtunnel host ctm-quota123 --host-header unchanged --origin-header unchanged\n', stderr: '' };
    if (args[0] === 'access' && args[1] === 'list') {
      return { stdout: '{"accessControlEntries":[{"type":"Anonymous","scopes":["connect"]}]}\n', stderr: '' };
    }
    return { stdout: '', stderr: '' };
  };
  let fetches = 0;

  const result = await checkMicrosoftDevTunnelAvailability({
    configDir: tmp,
    port: 3456,
    verifyPublicAccess: true,
    execFile,
    spawn: () => {
      throw new Error('a standing edge block must not restart the host');
    },
    fetch: async () => {
      fetches += 1;
      throw new Error('no probe may run while the edge block is active');
    },
  });

  assert.equal(result.ok, false);
  assert.equal(result.recovered, false);
  assert.equal(result.reason, 'tunnel_quota_blocked');
  assert.equal(result.edge_block.blocked_until, blockedUntil);
  assert.equal(calls.some(([, args]) => args[0] === 'host'), false);
  assert.equal(fetches, 0, 'no public probe ran while the edge block is active');
});

test('availability check clears edge_block on the first non-429 probe after the block expires', async () => {
  const tmp = fs.mkdtempSync(path.join(tempRoot, 'ctm-devtunnel-edge-clear-test-'));
  const blockedUntil = new Date(Date.now() - 60 * 1000).toISOString(); // already expired
  writeManagedTunnelState(tmp, {
    edge_block: { kind: 'account_quota', blocked_until: blockedUntil, retry_after_ms: 60000, limiter: 'x-ms-ratelimit', observed_at: blockedUntil },
  });
  const execFile = async (file, args) => {
    if (file === 'ps') return { stdout: 'devtunnel host ctm-quota123 --host-header unchanged --origin-header unchanged\n', stderr: '' };
    if (args[0] === 'user' && args[1] === 'show') return { stdout: 'Logged in as owner@example.com\n', stderr: '' };
    if (args[0] === 'access' && args[1] === 'list') {
      return { stdout: '{"accessControlEntries":[{"type":"Anonymous","scopes":["connect"]}]}\n', stderr: '' };
    }
    return { stdout: '', stderr: '' };
  };

  const result = await checkMicrosoftDevTunnelAvailability({
    configDir: tmp,
    port: 3456,
    verifyPublicAccess: true,
    probeRetryDelayMs: 0,
    execFile,
    spawn: () => {
      throw new Error('a healthy probe after the block must not restart the host');
    },
    fetch: async () => ({ status: 200, statusText: 'OK', headers: { get: () => '' }, body: { cancel() {} } }),
  });

  assert.equal(result.ok, true);
  assert.equal(result.reason, 'running');
  const state = loadManagedTunnelState({ configDir: tmp });
  assert.equal(state.edge_block, null, 'the first healthy probe after the block clears it');
});

// --- (lead security follow-up): a block window from headers is UNTRUSTED — clamp it and
// bound probe suppression by a recheck hour so a huge/forged Retry-After (or a 429 from CTM's
// OWN anonymous rate limiter) can never silence probing and recovery for an arbitrary time. ---

test('parseTunnelEdgeRateLimit clamps a 10-year Retry-After to the 7-day cap with clamped:true', () => {
  const nowMs = Date.parse('2026-04-01T00:00:00Z');
  assert.equal(EDGE_BLOCK_MAX_MS, 7 * 24 * 60 * 60_000);
  // Retry-After: 315,532,800 s ≈ 10 years.
  const clampedResult = parseTunnelEdgeRateLimit({ 'Retry-After': String(10 * 365.25 * 24 * 3600) }, nowMs);
  assert.equal(clampedResult.clamped, true);
  assert.equal(clampedResult.retry_after_ms, EDGE_BLOCK_MAX_MS);
  assert.equal(clampedResult.blocked_until, new Date(nowMs + EDGE_BLOCK_MAX_MS).toISOString());
  // The same huge window inside the sample header set (Retry-After wins precedence, then clamps).
  const withObserved = parseTunnelEdgeRateLimit({ ...SAMPLE_EDGE_429_HEADERS, 'Retry-After': String(10 * 365.25 * 24 * 3600) }, nowMs);
  assert.equal(withObserved.clamped, true);
  assert.equal(withObserved.retry_after_ms, EDGE_BLOCK_MAX_MS);
  assert.equal(withObserved.blocked_until, new Date(nowMs + EDGE_BLOCK_MAX_MS).toISOString());
});

test('parseTunnelEdgeRateLimit clamps a 30-day x-ms-ratelimit-reset epoch and floors a past reset at now', () => {
  const nowMs = Date.parse('2026-04-01T00:00:00Z');
  const DAY = 24 * 60 * 60 * 1000;
  // 30 days ahead → clamped to the 7-day cap; blocked_until follows the CLAMPED window.
  const far = parseTunnelEdgeRateLimit({ 'x-ms-ratelimit-reset': String(Math.round((nowMs + 30 * DAY) / 1000)) }, nowMs);
  assert.equal(far.clamped, true);
  assert.equal(far.retry_after_ms, EDGE_BLOCK_MAX_MS);
  assert.equal(far.blocked_until, new Date(nowMs + EDGE_BLOCK_MAX_MS).toISOString(), 'the epoch path is clamped too');
  // A reset in the past counts as 0 → blocked_until = now.
  const past = parseTunnelEdgeRateLimit({ 'x-ms-ratelimit-reset': String(Math.round((nowMs - DAY) / 1000)) }, nowMs);
  assert.equal(past.clamped, false);
  assert.equal(past.retry_after_ms, 0);
  assert.equal(past.blocked_until, new Date(nowMs).toISOString());
});

test('availability check skips the probe within the recheck hour and re-probes after it (429 refreshes, 200 clears)', async () => {
  const tmp = fs.mkdtempSync(path.join(tempRoot, 'ctm-devtunnel-edge-recheck-test-'));
  const HOUR = 60 * 60 * 1000;
  const t0 = Date.parse('2026-04-01T00:00:00Z');
  // A 7-day block observed at t0: health-level active for days, but the PROBE gate is bounded
  // by the recheck hour — the watchdog re-probes the edge at most once per hour.
  writeManagedTunnelState(tmp, {
    edge_block: {
      kind: 'account_quota',
      blocked_until: new Date(t0 + 7 * 24 * HOUR).toISOString(),
      retry_after_ms: EDGE_BLOCK_MAX_MS,
      limiter: 'x-ms-ratelimit',
      observed_at: new Date(t0).toISOString(),
    },
  });
  const execFile = async (file, args) => {
    if (file === 'ps') return { stdout: 'devtunnel host ctm-quota123 --host-header unchanged --origin-header unchanged\n', stderr: '' };
    if (args[0] === 'user' && args[1] === 'show') return { stdout: 'Logged in as owner@example.com\n', stderr: '' };
    if (args[0] === 'access' && args[1] === 'list') {
      return { stdout: '{"accessControlEntries":[{"type":"Anonymous","scopes":["connect"]}]}\n', stderr: '' };
    }
    return { stdout: '', stderr: '' };
  };
  let fetches = 0;
  const baseOpts = {
    configDir: tmp,
    port: 3456,
    verifyPublicAccess: true,
    probeRetryDelayMs: 0,
    execFile,
    spawn: () => {
      throw new Error('probe suppression must never restart the host');
    },
  };

  // t0 + 30 min: inside the recheck hour → NO fetch.
  const beforeFetch = await checkMicrosoftDevTunnelAvailability({
    ...baseOpts,
    now: () => t0 + 30 * 60 * 1000,
    fetch: async () => {
      fetches += 1;
      throw new Error('no probe may run within the recheck hour');
    },
  });
  assert.equal(beforeFetch.reason, 'tunnel_quota_blocked');
  assert.equal(fetches, 0, 'observed_at + 30 min: no fetch (within the recheck hour)');

  // t0 + 61 min: recheck due → exactly ONE probe fetch. A 429 re-persists with a FRESH observed_at.
  fetches = 0;
  const rechecked = await checkMicrosoftDevTunnelAvailability({
    ...baseOpts,
    now: () => t0 + 61 * 60 * 1000,
    fetch: async () => {
      fetches += 1;
      return {
        status: 429,
        statusText: 'Too Many Requests',
        headers: { get: (name) => (name in SAMPLE_EDGE_429_HEADERS ? SAMPLE_EDGE_429_HEADERS[name] : '') },
        body: { cancel() {} },
      };
    },
  });
  assert.equal(rechecked.reason, 'tunnel_quota_blocked');
  assert.equal(fetches, 1, 'observed_at + 61 min: exactly one recheck probe fetch');
  const refreshedState = loadManagedTunnelState({ configDir: tmp });
  assert.ok(Date.parse(refreshedState.edge_block.observed_at) >= t0 + 61 * 60 * 1000,
    'a 429 recheck refreshes observed_at so the next recheck window starts from it');

  // The fresh observed_at resets the recheck hour: 30 min after the refresh → NO fetch again.
  const tRefresh = Date.parse(refreshedState.edge_block.observed_at);
  fetches = 0;
  await checkMicrosoftDevTunnelAvailability({
    ...baseOpts,
    now: () => tRefresh + 30 * 60 * 1000,
    fetch: async () => {
      fetches += 1;
      throw new Error('no probe within the hour after a 429 recheck');
    },
  });
  assert.equal(fetches, 0, '30 min after the refreshed observed_at: back inside the recheck hour');
});

test('a non-429 recheck after the recheck hour clears the block (fail-open suppression is bounded)', async () => {
  const tmp = fs.mkdtempSync(path.join(tempRoot, 'ctm-devtunnel-edge-recheck-clear-test-'));
  const HOUR = 60 * 60 * 1000;
  const t0 = Date.parse('2026-04-01T00:00:00Z');
  writeManagedTunnelState(tmp, {
    edge_block: {
      kind: 'account_quota',
      blocked_until: new Date(t0 + 7 * 24 * HOUR).toISOString(),
      retry_after_ms: EDGE_BLOCK_MAX_MS,
      limiter: 'x-ms-ratelimit',
      observed_at: new Date(t0).toISOString(),
    },
  });
  const execFile = async (file, args) => {
    if (file === 'ps') return { stdout: 'devtunnel host ctm-quota123 --host-header unchanged --origin-header unchanged\n', stderr: '' };
    if (args[0] === 'user' && args[1] === 'show') return { stdout: 'Logged in as owner@example.com\n', stderr: '' };
    if (args[0] === 'access' && args[1] === 'list') {
      return { stdout: '{"accessControlEntries":[{"type":"Anonymous","scopes":["connect"]}]}\n', stderr: '' };
    }
    return { stdout: '', stderr: '' };
  };
  let fetches = 0;
  const result = await checkMicrosoftDevTunnelAvailability({
    configDir: tmp,
    port: 3456,
    now: () => t0 + 61 * 60 * 1000,
    verifyPublicAccess: true,
    probeRetryDelayMs: 0,
    execFile,
    spawn: () => {
      throw new Error('a healthy recheck must not restart the host');
    },
    fetch: async () => {
      fetches += 1;
      return { status: 200, statusText: 'OK', headers: { get: () => '' }, body: { cancel() {} } };
    },
  });
  assert.equal(fetches, 1, 'exactly one recheck probe after the recheck hour');
  assert.equal(result.ok, true);
  assert.equal(result.reason, 'running');
  const state = loadManagedTunnelState({ configDir: tmp });
  assert.equal(state.edge_block, null, 'a 200 recheck clears the block even though blocked_until was days away');
});

test('edgeBlockSuppressesProbe bounds suppression by observed_at + EDGE_BLOCK_RECHECK_MS', () => {
  const HOUR = 60 * 60 * 1000;
  const t0 = Date.parse('2026-04-01T00:00:00Z');
  assert.equal(EDGE_BLOCK_RECHECK_MS, HOUR);
  const block = {
    blocked_until: new Date(t0 + 7 * 24 * HOUR).toISOString(),
    observed_at: new Date(t0).toISOString(),
  };
  // Inside the recheck hour → suppresses.
  assert.ok(edgeBlockSuppressesProbe(block, t0 + 30 * 60 * 1000), 'within the recheck hour the probe is suppressed');
  // Exactly at observed_at + 1 h → NOT suppressing (nowMs < limit is strict).
  assert.equal(edgeBlockSuppressesProbe(block, t0 + HOUR), null, 'the recheck hour has elapsed — probe again');
  // After it → not suppressing, even though blocked_until is days away.
  assert.equal(edgeBlockSuppressesProbe(block, t0 + 61 * 60 * 1000), null);
  // Legacy state without observed_at: blocked_until alone decides (itself capped at 7 days at parse).
  const legacy = { blocked_until: new Date(t0 + 7 * 24 * HOUR).toISOString() };
  assert.ok(edgeBlockSuppressesProbe(legacy, t0 + 2 * HOUR), 'no observed_at → blocked_until alone');
  assert.equal(edgeBlockSuppressesProbe(legacy, t0 + 8 * 24 * HOUR), null, 'past blocked_until → cleared');
  // An unparsable/absent block never suppresses.
  assert.equal(edgeBlockSuppressesProbe(null, t0), null);
  assert.equal(edgeBlockSuppressesProbe({}, t0), null);
  assert.equal(edgeBlockSuppressesProbe({ blocked_until: 'not-a-date' }, t0), null);
});

// --- Management API backoff ---------------------------------------------------------------

test('nextManagementBackoff returns null for non-rate-limit errors and backs off exponentially', () => {
  const nowMs = Date.parse('2026-04-01T00:00:00Z');
  const rateLimitError = 'Rate limit exceeded. Please wait about a minute and try again.\n';
  assert.equal(nextManagementBackoff(null, 'devtunnel CLI is not installed', nowMs), null, 'non-rate-limit failures never back off');

  const expectedRaw = [60, 120, 240, 480, 960, 1800]; // seconds; 6th is the 30 min cap
  let prev = null;
  for (let i = 0; i < expectedRaw.length; i += 1) {
    const next = nextManagementBackoff(prev, rateLimitError, nowMs, () => 0);
    assert.equal(next.failures, i + 1);
    assert.equal(next.last_error, rateLimitError);
    // random() = 0 → delay is exactly half the raw window, floored at 60 s.
    const delayMs = Date.parse(next.until) - nowMs;
    assert.ok(delayMs >= MANAGEMENT_BACKOFF_FLOOR_MS, 'delay never drops below the 60 s floor');
    assert.ok(delayMs <= expectedRaw[i] * 1000, 'delay is capped by the raw exponential window');
    prev = next;
  }
  assert.equal(MANAGEMENT_BACKOFF_FLOOR_MS, 60000);
  assert.equal(MANAGEMENT_BACKOFF_CAP_MS, 30 * 60000);

  // random() → 1 → delay is the full raw window, still capped by MANAGEMENT_BACKOFF_CAP_MS.
  const worst = nextManagementBackoff(null, rateLimitError, nowMs, () => 1);
  assert.equal(Date.parse(worst.until) - nowMs, 60000);
  let prevHigh = null;
  for (let i = 0; i < 6; i += 1) prevHigh = nextManagementBackoff(prevHigh, rateLimitError, nowMs, () => 1);
  assert.equal(Date.parse(prevHigh.until) - nowMs, MANAGEMENT_BACKOFF_CAP_MS, 'the 6th consecutive rate limit waits the 30 min cap');
});

test('availability check backs off the management API after a rate-limited restore (no CLI call while backing off)', async () => {
  const tmp = fs.mkdtempSync(path.join(tempRoot, 'ctm-devtunnel-mgmt-backoff-test-'));
  // Host is DEAD (no ps match) → the restore path runs and the CLI fails with the rate limit.
  writeManagedTunnelState(tmp, { pid: 1 });
  const rateLimitError = 'Rate limit exceeded. Please wait about a minute and try again.\n';
  const calls = [];
  const execFile = async (file, args) => {
    calls.push([file, args]);
    // pgrep's "no process matched" (exit 1, empty stdout) is the census's proved-empty
    // result, so the restore path proceeds to the CLI and hits the rate limit below.
    if (file === 'pgrep') throw Object.assign(new Error('pgrep: no process matched'), { code: 1, stdout: '' });
    if (file === 'ps') return { stdout: '', stderr: '' };
    if (args[0] === 'user' && args[1] === 'show') return { stdout: 'Logged in as owner@example.com\n', stderr: '' };
    const err = new Error(rateLimitError);
    err.stderr = rateLimitError;
    throw err;
  };

  const T0 = Date.parse('2026-04-01T00:00:00Z');
  const first = await checkMicrosoftDevTunnelAvailability({
    configDir: tmp,
    port: 3456,
    now: () => T0,
    execFile,
    spawn: () => {
      throw new Error('spawn must not be reached while the management API is rate-limited');
    },
  });
  assert.equal(first.ok, false);
  assert.ok(first.error.includes('Rate limit exceeded'), 'the restore failure is reported');
  const firstState = loadManagedTunnelState({ configDir: tmp });
  assert.ok(firstState.management_backoff, 'a rate-limited restore persists a management backoff');
  assert.equal(firstState.management_backoff.failures, 1);
  assert.ok(Date.parse(firstState.management_backoff.until) > T0, 'backoff window is in the future');
  assert.ok(calls.length > 0, 'the first check did call the CLI');

  // Second check 30 s later (inside the 60 s floor): NO CLI call, no restore attempt.
  const callsBefore = calls.length;
  const second = await checkMicrosoftDevTunnelAvailability({
    configDir: tmp,
    port: 3456,
    now: () => T0 + 30 * 1000,
    execFile,
    spawn: () => {
      throw new Error('spawn must not be reached while the management API is backing off');
    },
  });
  assert.equal(second.ok, false);
  assert.equal(second.skipped, true);
  assert.equal(second.reason, 'management_backoff');
  assert.equal(second.retry_at, firstState.management_backoff.until);
  // Only the platform keep-awake capability probe may run while backing off: on Linux
  // planKeepAwake asks `which systemd-inhibit` through the injected execFile (macOS's
  // caffeinate needs no probe).
  assert.deepEqual(calls.slice(callsBefore).filter(([file]) => file !== 'which'), [],
    'no CLI call was made during the backoff window');
});

test('availability check clears the management backoff after a successful restore', async () => {
  const tmp = fs.mkdtempSync(path.join(tempRoot, 'ctm-devtunnel-mgmt-backoff-clear-test-'));
  writeManagedTunnelState(tmp, {
    pid: 1,
    management_backoff: { failures: 2, until: new Date(Date.now() - 1000).toISOString(), last_error: 'Rate limit exceeded.' },
  });
  const execFile = async (file, args) => {
    if (file === 'ps') return { stdout: 'devtunnel host ctm-quota123 --host-header unchanged --origin-header unchanged\n', stderr: '' };
    if (args[0] === 'user' && args[1] === 'show') return { stdout: 'Logged in as owner@example.com\n', stderr: '' };
    return { stdout: '', stderr: '' };
  };

  const result = await checkMicrosoftDevTunnelAvailability({
    configDir: tmp,
    port: 3456,
    execFile,
  });

  assert.equal(result.ok, true);
  assert.equal(result.reason, 'running', 'the host is alive, so no restore was needed');
  const state = loadManagedTunnelState({ configDir: tmp });
  assert.equal(state.management_backoff, null, 'a successful check after the backoff expired clears it');
});

test('stopMicrosoftDevTunnel does not kill a pid that is not the saved devtunnel host', async () => {
  const tmp = fs.mkdtempSync(path.join(tempRoot, 'ctm-devtunnel-safe-stop-test-'));
  const setupDir = path.join(tmp, 'microsoft-dev-tunnel');
  fs.mkdirSync(setupDir, { recursive: true });
  fs.writeFileSync(path.join(setupDir, 'managed-tunnel.json'), JSON.stringify({
    version: 1,
    pid: process.pid,
    tunnel_id: 'ctm-safe123',
    desired_running: true,
    origin: 'https://safe123-3456.usw2.devtunnels.ms',
    started_at: new Date().toISOString(),
  }));
  const kills = [];
  const execFile = async (file, args) => {
    if (file === 'ps') return { stdout: 'node packages/ctm/server.js\n', stderr: '' };
    return { stdout: '', stderr: '' };
  };

  const result = await stopMicrosoftDevTunnel({
    configDir: tmp,
    port: 3456,
    execFile,
    kill: (pid, signal) => kills.push([pid, signal]),
  });

  assert.equal(result.ok, true);
  assert.equal(result.stopped, false);
  assert.deepEqual(kills, []);
  const state = loadManagedTunnelState({ configDir: tmp });
  assert.equal(state.desired_running, false);
  assert.equal(state.pid, null);
});

test('stopMicrosoftDevTunnel clears keep-awake intent with the tunnel', async () => {
  const tmp = fs.mkdtempSync(path.join(tempRoot, 'ctm-devtunnel-stop-awake-test-'));
  const setupDir = path.join(tmp, 'microsoft-dev-tunnel');
  fs.mkdirSync(setupDir, { recursive: true });
  fs.writeFileSync(path.join(setupDir, 'managed-tunnel.json'), JSON.stringify({
    version: 1,
    pid: null,
    tunnel_id: 'ctm-stopawake123',
    desired_running: true,
    origin: 'https://stopawake123-3456.usw2.devtunnels.ms',
  }));
  fs.writeFileSync(path.join(setupDir, 'keep-awake.json'), JSON.stringify({
    version: 1,
    enabled: true,
    pid: 0,
    parent_pid: 12345,
    command: 'caffeinate -i -m -s -w 12345',
  }));

  const result = await stopMicrosoftDevTunnel({ configDir: tmp, port: 3456 });

  assert.equal(result.ok, true);
  assert.equal(result.keep_awake.enabled, false);
  assert.equal(loadKeepAwakeState({ configDir: tmp }).enabled, false);
});

test('classifyDevTunnelHostEventText recognizes auth failures, drops, and recovery', () => {
  assert.equal(classifyDevTunnelHostEventText('devtunnel: Error: unauthorized (401)'), 'auth_failure');
  assert.equal(classifyDevTunnelHostEventText('The refresh token has expired'), 'auth_failure');
  assert.equal(
    classifyDevTunnelHostEventText('ClientSSH: Session closed unexpectedly due to ConnectionLost, "Connection lost."'),
    'connection_lost'
  );
  assert.equal(classifyDevTunnelHostEventText('Connection to host tunnel relay restored.'), 'reconnected');
  assert.equal(classifyDevTunnelHostEventText('Hosting port: 3456'), null);
  assert.equal(classifyDevTunnelHostEventText(''), null);
});

function seedManagedState(tmp, extra = {}) {
  const dir = path.join(tmp, 'microsoft-dev-tunnel');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'managed-tunnel.json'),
    JSON.stringify({ version: 1, tunnel_id: 'ctm-test123', desired_running: true, ...extra })
  );
}

test('appendManagedTunnelHostEvent records, suppresses repeats, and caps the ring buffer', async () => {
  const tmp = fs.mkdtempSync(path.join(tempRoot, 'ctm-devtunnel-events-test-'));
  // No managed state yet → nothing to record against.
  assert.equal(await appendManagedTunnelHostEvent({ type: 'connection_lost' }, { configDir: tmp }), null);

  seedManagedState(tmp);
  const first = await appendManagedTunnelHostEvent({ type: 'connection_lost', detail: 'Connection lost.' }, { configDir: tmp });
  assert.equal(first.type, 'connection_lost');
  // Same type again inside the suppression window → dropped (devtunnel spews
  // several lines per drop).
  assert.equal(await appendManagedTunnelHostEvent({ type: 'connection_lost', detail: 'again' }, { configDir: tmp }), null);
  // A different type records immediately.
  const rec = await appendManagedTunnelHostEvent({ type: 'reconnected' }, { configDir: tmp });
  assert.equal(rec.type, 'reconnected');

  // Ring buffer caps at 30 entries.
  for (let i = 0; i < 40; i++) {
    await appendManagedTunnelHostEvent({ type: `event_${i}`, detail: '' }, { configDir: tmp, hostEventRepeatSuppressMs: 0 });
  }
  const state = loadManagedTunnelState({ configDir: tmp });
  assert.equal(state.host_events.length, 30);
  assert.equal(state.host_events[state.host_events.length - 1].type, 'event_39');
});

test('a host event appended during exported stop is retained after stop publishes terminal state', async () => {
  const tmp = fs.mkdtempSync(path.join(tempRoot, 'ctm-devtunnel-stop-event-race-'));
  seedManagedState(tmp, { pid: null, tunnel_id: 'ctm-race123', desired_running: true, origin: 'https://race-3456.usw2.devtunnels.ms', host_header_mode: 'default' });
  const statePath = path.join(tmp, 'microsoft-dev-tunnel', 'managed-tunnel.json');
  let resolveRead;
  const managedRead = new Promise((resolve) => { resolveRead = resolve; });
  let observedManagedRead = false;
  const injectedFs = new Proxy(fs, {
    get(target, property, receiver) {
      if (property === 'readFileSync') {
        return (filePath, ...args) => {
          const value = target.readFileSync(filePath, ...args);
          if (!observedManagedRead && path.resolve(filePath) === statePath) {
            observedManagedRead = true;
            resolveRead();
          }
          return value;
        };
      }
      return Reflect.get(target, property, receiver);
    },
  });
  const options = { configDir: tmp, fs: injectedFs, platform: 'unsupported', lockWaitMs: 500 };

  const stopping = stopMicrosoftDevTunnel(options);
  await managedRead;
  const appended = appendManagedTunnelHostEvent({ type: 'connection_lost', detail: 'Connection lost.' }, options);
  const stopped = await stopping;
  const entry = await appended;
  const finalState = loadManagedTunnelState({ configDir: tmp });

  assert.equal(stopped.ok, true);
  assert.ok(entry);
  assert.equal(finalState.desired_running, false);
  assert.equal(finalState.tunnel_id, 'ctm-race123');
  assert.equal(finalState.origin, 'https://race-3456.usw2.devtunnels.ms');
  assert.equal(finalState.host_header_mode, 'default');
  assert.deepEqual(finalState.host_events, [entry]);
});

test('exported access inspection waits for stop and persists diagnostics onto terminal state', async () => {
  const tmp = fs.mkdtempSync(path.join(tempRoot, 'ctm-devtunnel-stop-access-race-'));
  seedManagedState(tmp, { pid: null, tunnel_id: 'ctm-accessrace123', desired_running: true, origin: 'https://accessrace-3456.usw2.devtunnels.ms' });
  const statePath = path.join(tmp, 'microsoft-dev-tunnel', 'managed-tunnel.json');
  let resolveRead;
  const managedRead = new Promise((resolve) => { resolveRead = resolve; });
  let observedManagedRead = false;
  const injectedFs = new Proxy(fs, {
    get(target, property, receiver) {
      if (property === 'readFileSync') {
        return (filePath, ...args) => {
          const value = target.readFileSync(filePath, ...args);
          if (!observedManagedRead && path.resolve(filePath) === statePath) {
            observedManagedRead = true;
            resolveRead();
          }
          return value;
        };
      }
      return Reflect.get(target, property, receiver);
    },
  });
  const stopping = stopMicrosoftDevTunnel({ configDir: tmp, fs: injectedFs, platform: 'unsupported' });
  await managedRead;
  const inspecting = inspectMicrosoftTunnelAccess('ctm-accessrace123', {
    configDir: tmp,
    execFile: async () => ({ stdout: '{"accessControlEntries":[{"subjects":["anonymous"],"scopes":["connect"],"accessType":"allow"}]}' }),
  });

  const stopped = await stopping;
  const access = await inspecting;
  const finalState = loadManagedTunnelState({ configDir: tmp });
  assert.equal(stopped.ok, true);
  assert.equal(access.anonymous_connect, true);
  assert.equal(finalState.desired_running, false);
  assert.equal(finalState.pid, null);
  assert.equal(finalState.access.anonymous_connect, true);
  assert.equal(finalState.access_mode, 'ctm_authenticated');
});

test('host output emitted after stop is ignored when its child pid is no longer current', async (t) => {
  const tmp = fs.mkdtempSync(path.join(tempRoot, 'ctm-devtunnel-stale-watcher-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  let child;
  let settleEvent;
  const eventSettled = new Promise((resolve) => { settleEvent = resolve; });
  const started = await applyMicrosoftDevTunnelSetup({}, {
    configDir: tmp,
    port: 3456,
    execFile: async (_file, args) => {
      if (args[0] === '--version') return { stdout: 'devtunnel 1.0.1886\n', stderr: '' };
      if (args[0] === 'user' && args[1] === 'show') return { stdout: 'Logged in as owner@example.com\n', stderr: '' };
      if (args[0] === 'create') return { stdout: '', stderr: '' };
      return { stdout: '', stderr: '' };
    },
    spawn: () => {
      child = new EventEmitter();
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      // A pid that can never be live (process.kill(pid, 0) is ESRCH): the old fake 53191 collided
      // with a real node process on a loaded host, stop inspected it as process_state unknown
      // and refused — the test was about the stale watcher, not about a live foreign pid.
      child.pid = 2147483647;
      process.nextTick(() => child.stdout.emit('data', 'Connect via browser: https://stalewatcher-3456.usw2.devtunnels.ms\n'));
      return child;
    },
    onHostEventSettled: settleEvent,
    kill: () => {},
  });
  assert.equal(started.ok, true);
  // The fake child pid may belong to a live host process, and stop verifies a live pid with a real
  // `ps -p` (1.5 s timeout) unless execFile is injected; under load that timed out and stop refused.
  // Answer ps with an unrelated command so the pid reads as stale on every host.
  const stopped = await stopMicrosoftDevTunnel({
    configDir: tmp,
    platform: 'unsupported',
    execFile: async (file) => (file === 'ps'
      ? { stdout: 'node packages/ctm/server.js\n', stderr: '' }
      : { stdout: '', stderr: '' }),
  });
  assert.equal(stopped.ok, true);
  child.stdout.emit('data', 'Connection lost.\n');

  const settled = await eventSettled;
  const finalState = loadManagedTunnelState({ configDir: tmp });
  assert.equal(settled.persisted, false);
  assert.equal(finalState.pid, null);
  assert.equal(finalState.desired_running, false);
  assert.equal((finalState.host_events || []).some((event) => event.type === 'connection_lost'), false);
});

test('checkMicrosoftDevTunnelLoginStatus records a credential_expired host event on signed-in→out transition', async () => {
  const tmp = fs.mkdtempSync(path.join(tempRoot, 'ctm-devtunnel-credexp-test-'));
  seedManagedState(tmp);
  const dir = path.join(tmp, 'microsoft-dev-tunnel');
  fs.writeFileSync(
    path.join(dir, 'login-process.json'),
    JSON.stringify({ provider: 'github', provider_label: 'GitHub', signed_in: true, running: false })
  );
  const execFile = async (file, args) => {
    if (file === 'devtunnel' && args.join(' ') === 'user show') {
      return { stdout: 'not logged in\n', stderr: '' };
    }
    return { stdout: '', stderr: '' };
  };

  const result = await checkMicrosoftDevTunnelLoginStatus({ configDir: tmp, execFile, includeSetup: false });
  assert.equal(result.signed_in, false);
  const events = loadManagedTunnelState({ configDir: tmp }).host_events || [];
  assert.equal(events.length, 1);
  assert.equal(events[0].type, 'credential_expired');

  // Re-checking while still signed out must NOT record the event again
  // (transition-edge only).
  await checkMicrosoftDevTunnelLoginStatus({ configDir: tmp, execFile, includeSetup: false });
  assert.equal((loadManagedTunnelState({ configDir: tmp }).host_events || []).length, 1);

  // Signing back in records a signed_in event.
  const execFileIn = async (file, args) => {
    if (file === 'devtunnel' && args.join(' ') === 'user show') {
      return { stdout: 'Logged in as ExampleUser using GitHub.\n', stderr: '' };
    }
    return { stdout: '', stderr: '' };
  };
  await checkMicrosoftDevTunnelLoginStatus({ configDir: tmp, execFile: execFileIn, includeSetup: false });
  const after = loadManagedTunnelState({ configDir: tmp }).host_events || [];
  assert.equal(after.length, 2);
  assert.equal(after[1].type, 'signed_in');
});

// --- macOS-26 Microsoft sign-in fix: version guard, browser-auth, orphan recovery ---

test('isTunnelOwnershipError recognizes a not-owned tunnel and ignores unrelated failures', () => {
  const real = 'Tunnel service error: Request not permitted. Unauthorized tunnel access: '
    + 'Authenticated user has scopes [create]; expected one or more of [manage, manage:ports, host].';
  assert.equal(isTunnelOwnershipError(real), true);
  assert.equal(isTunnelOwnershipError({ host_log_tail: real }), true);
  assert.equal(isTunnelOwnershipError({ message: real }), true);
  assert.equal(isTunnelOwnershipError('devtunnel host exited before becoming ready (1).'), false);
  assert.equal(isTunnelOwnershipError('An item with the same key has already been added. Key: host'), false);
  assert.equal(isTunnelOwnershipError(''), false);
});

test('devTunnelVersionAtLeast gates the macOS-26 browser-auth fix at DEVTUNNEL_MIN_VERSION', () => {
  assert.deepEqual(parseDevTunnelVersion('Tunnel CLI version: 1.0.1824+9e602bae78'), [1, 0, 1824]);
  assert.equal(DEVTUNNEL_MIN_VERSION, '1.0.1886');
  assert.equal(devTunnelVersionAtLeast('1.0.1824+9e602bae78'), false);
  assert.equal(devTunnelVersionAtLeast('1.0.1886+37d3b95bd3'), true);
  assert.equal(devTunnelVersionAtLeast('1.0.1900'), true);
  assert.equal(devTunnelVersionAtLeast('2.0.0'), true);
  assert.equal(devTunnelVersionAtLeast('garbage'), null);
});

test('parseDevTunnelBrowserAuthUrl extracts the MSAL interactive authorize URL', () => {
  const verbose = [
    'MSAL: Using system browser.',
    'MSAL: [DefaultOsBrowser] Authorization URI with form_post: '
      + 'https://login.microsoftonline.com/common/oauth2/v2.0/authorize?scope=x&response_type=code&client_id=y&redirect_uri=http%3A%2F%2Flocalhost%3A64838',
    'MSAL: Listening for authorization code on http://localhost:64838/',
  ].join('\n');
  const url = parseDevTunnelBrowserAuthUrl(verbose);
  assert.match(url, /^https:\/\/login\.microsoftonline\.com\/common\/oauth2\/v2\.0\/authorize\?/);
  assert.ok(url.includes('response_type=code'));
  assert.equal(parseDevTunnelBrowserAuthUrl('no url here'), '');
});

test('parseDevTunnelBrowserAuthUrl accepts only complete, valid loopback authorization URLs', () => {
  const valid = 'https://login.microsoftonline.com/common/oauth2/v2.0/authorize?scope=x&response_type=code&client_id=fixture-client&redirect_uri=http%3A%2F%2Flocalhost%3A64838';
  assert.equal(parseDevTunnelBrowserAuthUrl(valid), '', 'end of input is not a stream delimiter');
  assert.equal(parseDevTunnelBrowserAuthUrl(`${valid}\n`), valid);
  for (const host of ['127.0.0.1', '[::1]']) {
    const redirectUri = `http://${host}:64838`;
    const candidate = `https://login.microsoftonline.com/common/oauth2/v2.0/authorize?response_type=code&client_id=fixture&redirect_uri=${encodeURIComponent(redirectUri)}`;
    assert.equal(parseDevTunnelBrowserAuthUrl(`${candidate}\n`), candidate, `accept explicit-port loopback ${host}`);
  }

  const invalid = [
    'https://login.microsoftonline.com/common/oauth2/v2.0/authorize?scope=x\n',
    'https://login.microsoftonline.com/common/oauth2/v2.0/authorize?response_type=code&redirect_uri=http%3A%2F%2Flocalhost%3A64838\n',
    'https://login.microsoftonline.com/common/oauth2/v2.0/authorize?response_type=code&client_id=fixture\n',
    'https://login.microsoftonline.com/common/oauth2/v2.0/authorize?response_type=code&client_id=&redirect_uri=http%3A%2F%2Flocalhost%3A64838\n',
    'https://login.microsoftonline.com/common/oauth2/v2.0/authorize?response_type=code&client_id=fixture&redirect_uri=\n',
    'https://login.microsoftonline.com/common/oauth2/v2.0/authorize?response_type=code&response_type=code&client_id=fixture&redirect_uri=http%3A%2F%2Flocalhost%3A64838\n',
    'https://login.microsoftonline.com/common/oauth2/v2.0/authorize?response_type=code&client_id=one&client_id=two&redirect_uri=http%3A%2F%2Flocalhost%3A64838\n',
    'https://login.microsoftonline.com/common/oauth2/v2.0/authorize?response_type=code&client_id=fixture&redirect_uri=http%3A%2F%2Flocalhost%3A64838&redirect_uri=http%3A%2F%2Flocalhost%3A64839\n',
    'https://login.microsoftonline.com/common/oauth2/v2.0/authorize?response_type=token&client_id=fixture&redirect_uri=http%3A%2F%2Flocalhost%3A64838\n',
    'https://login.microsoftonline.com/common/oauth2/v2.0/authorize?response_type=code&client_id=fixture&redirect_uri=http%3A%2F%2Fexample.com%3A64838\n',
    'https://login.microsoftonline.com/common/oauth2/v2.0/authorize?response_type=code&client_id=fixture&redirect_uri=http%3A%2Flocalhost\n',
    'https://login.microsoftonline.com/common/oauth2/v2.0/authorize?response_type=code&client_id=fixture&redirect_uri=http%3A%2F%2Flocalhost%3A0\n',
    'https://login.microsoftonline.com/common/oauth2/v2.0/authorize?response_type=code&client_id=fixture&redirect_uri=http%3A%2F%2Flocalhost%3A65536\n',
    'https://login.microsoftonline.com/common/oauth2/v2.0/authorize?response_type=code&client_id=fixture&redirect_uri=http%3A%2F%2Fuser%40localhost%3A64838\n',
    'https://login.microsoftonline.com/common/oauth2/v2.0/authorize?response_type=code&client_id=fixture&redirect_uri=http%3A%2F%2Flocalhost%3A64838%23fragment\n',
    'https://login.microsoftonline.com.evil.test/common/oauth2/v2.0/authorize?response_type=code&client_id=fixture&redirect_uri=http%3A%2Flocalhost%3A64838\n',
    'https://login.microsoftonline.com/common/oauth2/v2.0/authorize?response_type=code&client_id=fixture&redirect_uri=http%3A%2Flocalhost%3A64838#fragment\n',
    'not a URL https://login.microsoftonline.com/common/oauth2/v2.0/authorize?response_type=code&client_id=fixture&redirect_uri=http%3A%2Flocalhost%3A64838',
  ];
  for (const candidate of invalid) {
    assert.equal(parseDevTunnelBrowserAuthUrl(candidate), '', `reject invalid candidate: ${candidate.slice(0, 80)}`);
  }
  assert.equal(
    parseDevTunnelBrowserAuthUrl(`https://login.microsoftonline.com/common/oauth2/v2.0/authorize?scope=x\n${valid}\n`),
    valid,
    'an invalid earlier candidate does not block a later valid one',
  );
});

test('startMicrosoftDevTunnelLogin waits for the delimited complete browser URL before publishing it', () => {
  const tmp = fs.mkdtempSync(path.join(tempRoot, 'ctm-devtunnel-browser-url-stream-'));
  const logWrites = [];
  const fsWithCapturedLogs = {
    ...fs,
    createWriteStream: () => {
      const stream = new EventEmitter();
      stream.destroyed = false;
      stream.write = (text) => { logWrites.push(String(text)); return true; };
      stream.end = () => { stream.destroyed = true; };
      return stream;
    },
  };
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.pid = 51888;
  const started = startMicrosoftDevTunnelLogin({ provider: 'microsoft' }, {
    configDir: tmp,
    fs: fsWithCapturedLogs,
    spawn: () => child,
  });
  const fullUrl = 'https://login.microsoftonline.com/common/oauth2/v2.0/authorize?client_id=fixture-client&response_type=code&redirect_uri=http%3A%2F%2Flocalhost%3A64838&state=fixture-state';
  const chunks = [
    'https://login.microsoftonline.com/common/oauth2/v2.0/authorize',
    '?client_id=fixture-client',
    '&response_type=code&redirect_uri=http%3A%2F%2Flocalhost%3A64838',
    '&state=fixture-state',
  ];
  assert.equal(parseDevTunnelBrowserAuthUrl(`${chunks.join('')}\n`), fullUrl);
  for (const chunk of chunks) {
    child.stdout.emit('data', chunk);
    assert.equal(loadLoginProcessState({ configDir: tmp, fs: fsWithCapturedLogs }).login_url, undefined);
    assert.deepEqual(logWrites, [], 'no browser-ready status is published for partial output');
  }
  child.stdout.emit('data', '\n');
  assert.match(logWrites.join(''), /Opening Microsoft sign-in in your browser/);
  assert.equal(loadLoginProcessState({ configDir: tmp, fs: fsWithCapturedLogs }).login_url, fullUrl);
  child.emit('exit', 1, null);
  assert.equal(started.login.auth_mode, 'browser');
});

test('startMicrosoftDevTunnelLogin uses browser-auth (-v, no -d) for Microsoft and device-code for GitHub', () => {
  const tmp = fs.mkdtempSync(path.join(tempRoot, 'ctm-devtunnel-login-mode-'));
  const spawns = [];
  const spawn = (file, args) => {
    spawns.push(args.join(' '));
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.pid = 51000 + spawns.length;
    return child;
  };
  const msResult = startMicrosoftDevTunnelLogin({ provider: 'microsoft' }, { configDir: tmp, spawn });
  assert.equal(msResult.login.auth_mode, 'browser');
  const msArgs = spawns[spawns.length - 1];
  assert.ok(msArgs.includes('-e'), 'Microsoft login uses -e (Entra)');
  assert.ok(msArgs.includes('-v'), 'browser-auth adds -v to capture the URL');
  assert.ok(!/\s-d\b/.test(' ' + msArgs), 'Microsoft browser-auth must NOT pass -d');

  const ghResult = startMicrosoftDevTunnelLogin({ provider: 'github' }, { configDir: tmp, spawn });
  assert.equal(ghResult.login.auth_mode, 'device_code');
  const ghArgs = spawns[spawns.length - 1];
  assert.ok(ghArgs.includes('-g'), 'GitHub login uses -g');
  assert.ok(ghArgs.includes('-d'), 'GitHub keeps device-code');

  // Explicit device_code:true forces device-code even for Microsoft (escape hatch).
  const forced = startMicrosoftDevTunnelLogin({ provider: 'microsoft', device_code: true }, { configDir: tmp, spawn });
  assert.equal(forced.login.auth_mode, 'device_code');
  assert.ok(spawns[spawns.length - 1].includes('-d'));
});

test('applyMicrosoftDevTunnelSetup preserves saved identity when the stored tunnel belongs to another account', async () => {
  const tmp = fs.mkdtempSync(path.join(tempRoot, 'ctm-devtunnel-orphan-'));
  const savedOrigin = 'https://oldorphan-3456.usw2.devtunnels.ms';
  // Seed a managed tunnel owned by a previous identity (the real orphan case).
  fs.mkdirSync(path.join(tmp, 'microsoft-dev-tunnel'), { recursive: true });
  fs.writeFileSync(
    path.join(tmp, 'microsoft-dev-tunnel', 'managed-tunnel.json'),
    JSON.stringify({ version: 1, tunnel_id: 'ctm-oldorphan', origin: savedOrigin,
      mobile_url: `${savedOrigin}/m/`, access_mode: 'ctm_authenticated',
      desired_running: true, pid: null, host_events: [] }),
  );
  const ownershipErr = 'Tunnel service error: Request not permitted. Unauthorized tunnel access: '
    + 'Authenticated user has scopes [create]; expected one or more of [manage, manage:ports, host].';
  const createdIds = [];
  const spawned = [];
  let hostCount = 0;
  const execFile = async (file, args) => {
    if (args[0] === '--version') return { stdout: 'devtunnel 1.0.1886\n', stderr: '' };
    if (args[0] === 'user' && args[1] === 'show') return { stdout: 'Logged in as owner@example.com\n', stderr: '' };
    if (args[0] === 'create') createdIds.push(args[1]);
    return { stdout: '', stderr: '' };
  };
  const spawn = (file, args) => {
    spawned.push(args);
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.pid = 52000 + hostCount;
    if (args[0] === 'host') {
      hostCount += 1;
      process.nextTick(() => {
        child.stderr.emit('data', ownershipErr + '\n');
        child.emit('exit', 1);
      });
    }
    return child;
  };

  const result = await applyMicrosoftDevTunnelSetup({}, {
    configDir: tmp,
    port: 3456,
    execFile,
    spawn,
    kill: () => {},
    pinCluster: false,
  });

  assert.equal(result.ok, false);
  assert.equal(result.error_code, 'devtunnel_origin_migration_required');
  assert.match(result.error, /saved tunnel ID and URL are retained.*owning account.*deliberate local migration/i);
  assert.equal(hostCount, 1, 'saved tunnel gets one host attempt');
  assert.ok(createdIds.every((id) => id === 'ctm-oldorphan'), 'only saved ID may be created');
  assert.equal(spawned.length, 1);
  const state = loadManagedTunnelState({ configDir: tmp });
  assert.equal(state.tunnel_id, 'ctm-oldorphan');
  assert.equal(state.origin, savedOrigin);
  assert.equal(state.mobile_url, `${savedOrigin}/m/`);
  assert.equal((state.host_events || []).some((e) => e.type === 'tunnel_recreated'), false);
  assert.ok((state.host_events || []).some((e) => e.type === 'origin_migration_required'));
  clearMicrosoftDevTunnelTraffic();
});

test('restore refuses cold-start ownership failure and keeps saved identity', async (t) => {
  const { tmp, spawned, execFile, fs: pinFs } = pinSetup(t, {
    tunnel_id: PIN_ID, origin: PIN_USW3, mobile_url: `${PIN_USW3}/m/`,
    access_mode: 'ctm_authenticated',
  });
  const ownership = 'Unauthorized tunnel access: authenticated account lacks host scope';
  const spawn = (file, args) => {
    spawned.push(args);
    return pinFakeChild(51101, (child) => { child.stderr.emit('data', `${ownership}\n`); child.emit('exit', 1); });
  };
  const result = await restoreMicrosoftDevTunnelHost({
    configDir: tmp, port: 3456, execFile, spawn, fs: pinFs, pinCluster: false,
    kill: () => {},
  });
  assert.equal(result.ok, false);
  assert.equal(result.error_code, 'devtunnel_origin_migration_required');
  assert.equal(spawned.length, 1);
  const state = loadManagedTunnelState({ configDir: tmp });
  assert.equal(state.tunnel_id, PIN_ID);
  assert.equal(state.origin, PIN_USW3);
  assert.equal(state.mobile_url, `${PIN_USW3}/m/`);
  assert.equal(state.desired_running, true);
  assert.equal(state.pid, null);
  assert.ok(state.last_restore_failed_at);
  assert.equal(state.restore_error, result.error);
  assert.match(state.restore_error, /reauthenticate with the owning account.*deliberate local migration/i);
  assert.doesNotMatch(state.restore_error, /Unauthorized tunnel access|account lacks host scope/i);
  assert.equal((state.host_events || []).some((event) => event.type === 'origin_migration_required'), true);
  assert.equal((state.host_events || []).some((event) => event.type === 'tunnel_recreated'), false);
});

test('apply reports ownership renewal failure without disturbing a healthy host', async () => {
  const tmp = fs.mkdtempSync(path.join(tempRoot, 'ctm-devtunnel-owned-renew-apply-'));
  const origin = 'https://renewowner-3456.usw2.devtunnels.ms';
  seedManagedState(tmp, {
    tunnel_id: 'ctm-renewowner', pid: process.pid, origin, mobile_url: `${origin}/m/`,
    access_mode: 'ctm_authenticated', access: { mode: 'ctm_authenticated', anonymous_connect: true },
    host_header_mode: 'passthrough',
  });
  const ownership = new Error('Unauthorized tunnel access: authenticated account lacks manage scope');
  const calls = [];
  const execFile = async (file, args) => {
    calls.push([file, args]);
    if (args[0] === '--version') return { stdout: 'devtunnel 1.0.1886\n', stderr: '' };
    if (args[0] === 'user' && args[1] === 'show') return { stdout: 'Logged in as owner@example.com\n', stderr: '' };
    if (file === 'ps') return { stdout: 'devtunnel host ctm-renewowner --host-header unchanged --origin-header unchanged\n', stderr: '' };
    if (args[0] === 'create') throw ownership;
    return { stdout: '', stderr: '' };
  };
  const spawned = [];
  const kills = [];
  const result = await applyMicrosoftDevTunnelSetup({}, {
    configDir: tmp, port: 3456, execFile,
    spawn: (...args) => { spawned.push(args); throw new Error('healthy host must not be replaced'); },
    kill: (...args) => kills.push(args),
  });
  assert.equal(result.ok, false);
  assert.equal(result.error_code, 'devtunnel_origin_migration_required');
  assert.equal(spawned.length, 0);
  assert.equal(kills.length, 0);
  const state = loadManagedTunnelState({ configDir: tmp });
  assert.equal(state.pid, process.pid);
  assert.equal(state.origin, origin);
  assert.equal(state.tunnel_id, 'ctm-renewowner');
  assert.equal((state.host_events || []).some((event) => event.type === 'origin_migration_required'), true);
  assert.equal(calls.some(([, args]) => args[0] === 'host'), false);
});

test('restore reports ownership renewal failure without killing or replacing a healthy host', async () => {
  const tmp = fs.mkdtempSync(path.join(tempRoot, 'ctm-devtunnel-owned-renew-restore-'));
  const origin = 'https://renewrestore-3456.usw2.devtunnels.ms';
  seedManagedState(tmp, {
    tunnel_id: 'ctm-renewrestore', pid: process.pid, origin, mobile_url: `${origin}/m/`,
    access_mode: 'ctm_authenticated', access: { mode: 'ctm_authenticated', anonymous_connect: true },
    host_header_mode: 'passthrough',
  });
  const calls = [];
  const ownership = new Error('Unauthorized tunnel access: authenticated account lacks manage scope');
  const execFile = async (file, args) => {
    calls.push([file, args]);
    if (file === 'ps') return { stdout: 'devtunnel host ctm-renewrestore --host-header unchanged --origin-header unchanged\n', stderr: '' };
    if (args[0] === 'port' && args[1] === 'create') throw ownership;
    if (args[0] === 'port' && args[1] === 'update') throw new Error('port update failed');
    return { stdout: '', stderr: '' };
  };
  const kills = [];
  const spawned = [];
  const result = await restoreMicrosoftDevTunnelHost({
    configDir: tmp, port: 3456, execFile, repairAccess: true,
    spawn: (...args) => { spawned.push(args); throw new Error('healthy host must not be replaced'); },
    kill: (...args) => kills.push(args),
  });
  assert.equal(result.ok, false);
  assert.equal(result.error_code, 'devtunnel_origin_migration_required');
  assert.equal(result.managed_tunnel.running, true);
  assert.equal(spawned.length, 0);
  assert.equal(kills.length, 0);
  const state = loadManagedTunnelState({ configDir: tmp });
  assert.equal(state.pid, process.pid);
  assert.equal(state.origin, origin);
  assert.equal((state.host_events || []).some((event) => event.type === 'origin_migration_required'), true);
});

test('fresh setup creates one initial ID and keeps ordinary temporary errors distinct', async () => {
  const tmp = fs.mkdtempSync(path.join(tempRoot, 'ctm-devtunnel-fresh-single-id-'));
  const createdIds = [];
  const execFile = async (file, args) => {
    if (args[0] === '--version') return { stdout: 'devtunnel 1.0.1886\n', stderr: '' };
    if (args[0] === 'user' && args[1] === 'show') return { stdout: 'Logged in as owner@example.com\n', stderr: '' };
    if (args[0] === 'create') createdIds.push(args[1]);
    return { stdout: '', stderr: '' };
  };
  const spawn = (file, args) => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.pid = 51201;
    process.nextTick(() => child.stdout.emit('data', 'Connect via browser: https://freshsingle-3456.usw2.devtunnels.ms\n'));
    return child;
  };
  const fresh = await applyMicrosoftDevTunnelSetup({}, { configDir: tmp, port: 3456, execFile, spawn, kill: () => {} });
  assert.equal(fresh.ok, true);
  assert.equal(fresh.recreated, false);
  assert.deepEqual(createdIds, [fresh.tunnel_id]);
  clearMicrosoftDevTunnelTraffic();

  const failedDir = fs.mkdtempSync(path.join(tempRoot, 'ctm-devtunnel-transient-'));
  seedManagedState(failedDir, { tunnel_id: 'ctm-transient', origin: 'https://transient-3456.usw2.devtunnels.ms' });
  const temporary = new Error('temporary service unavailable');
  const failed = await applyMicrosoftDevTunnelSetup({}, {
    configDir: failedDir, port: 3456,
    execFile: async (file, args) => {
      if (args[0] === '--version') return { stdout: 'devtunnel 1.0.1886\n', stderr: '' };
      if (args[0] === 'user' && args[1] === 'show') return { stdout: 'Logged in as owner@example.com\n', stderr: '' };
      if (args[0] === 'create') throw temporary;
      return { stdout: '', stderr: '' };
    },
    spawn: () => { throw new Error('host must not start after create failure'); },
  });
  assert.equal(failed.ok, false);
  assert.equal(failed.error_code, 'devtunnel_start_failed');
  assert.equal((loadManagedTunnelState({ configDir: failedDir }).host_events || []).some((event) => event.type === 'origin_migration_required'), false);
});

test('two Node callers through exported apply share one cold-start ID and host publication', async () => {
  const tmp = fs.mkdtempSync(path.join(tempRoot, 'ctm-devtunnel-cross-process-'));
  const script = path.join(tmp, 'apply-caller.js');
  const modulePath = path.resolve(__dirname, '../lib/microsoft-dev-tunnel-setup');
  fs.writeFileSync(script, `
    const fs = require('node:fs');
    const { EventEmitter } = require('node:events');
    const { applyMicrosoftDevTunnelSetup, loadManagedTunnelState } = require(${JSON.stringify(modulePath)});
    const configDir = process.argv[2];
    const send = (message) => process.send && process.send(message);
    process.on('message', (message) => { if (message.type === 'shutdown') process.exit(0); });
    const execFile = async (file, args) => {
      if (args[0] === '--version') return { stdout: 'devtunnel 1.0.1886\\n', stderr: '' };
      if (args[0] === 'user' && args[1] === 'show') return { stdout: 'Logged in as fixture@example.com\\n', stderr: '' };
      if (file === 'pgrep') {
        const state = loadManagedTunnelState({ configDir });
        return { stdout: state && state.pid ? '' + state.pid + '\\n' : '', stderr: '' };
      }
      if (file === 'ps' && args[0] === '-o') {
        const state = loadManagedTunnelState({ configDir });
        const wanted = String(args[3] || '').split(',');
        return { stdout: state && state.pid && wanted.indexOf(String(state.pid)) !== -1 ? ' ' + state.pid + ' 1 00:01:00 devtunnel host ' + state.tunnel_id + ' --host-header unchanged --origin-header unchanged\\n' : '', stderr: '' };
      }
      if (file === 'ps' && args[0] === '-p') {
        const state = loadManagedTunnelState({ configDir });
        return { stdout: state && Number(args[1]) === Number(state.pid) ? 'devtunnel host ' + state.tunnel_id + ' --host-header unchanged --origin-header unchanged\\n' : '', stderr: '' };
      }
      if (args[0] === 'create') send({ type: 'created', tunnelId: args[1] });
      return { stdout: '', stderr: '' };
    };
    const spawn = (file, args) => {
      const child = new EventEmitter();
      child.stdout = new EventEmitter(); child.stderr = new EventEmitter(); child.pid = process.pid;
      const index = args.indexOf('host'); const tunnelId = args[index + 1];
      send({ type: 'spawn', tunnelId });
      process.on('message', (message) => {
        if (message.type === 'ready' && child.stdout) child.stdout.emit('data', 'Connect via browser: https://' + tunnelId + '-3456.usw2.devtunnels.ms\\n');
      });
      return child;
    };
    send({ type: 'started' });
    applyMicrosoftDevTunnelSetup({}, { configDir, port: 3456, execFile, spawn, kill: () => {}, lockWaitMs: 5000, sleep: () => { send({ type: 'lease-wait' }); return new Promise(setImmediate); } })
      .then((result) => send({ type: 'done', ok: result.ok, reused: result.reused, tunnelId: result.tunnel_id, errorCode: result.error_code }))
      .catch((error) => send({ type: 'done', ok: false, thrown: error.message }));
  `);
  let first; let second;
  const createdIds = [];
  const spawnedCallers = [];
  try {
    first = fork(script, [tmp], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
    first.on('message', (message) => {
      if (message.type === 'created') createdIds.push(message.tunnelId);
      if (message.type === 'spawn') spawnedCallers.push(first.pid);
    });
    const firstSpawn = waitForChildMessage(first, 'spawn');
    const firstDone = waitForChildMessage(first, 'done');
    await waitForChildMessage(first, 'started');
    const spawning = await firstSpawn;
    second = fork(script, [tmp], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
    second.on('message', (message) => {
      if (message.type === 'created') createdIds.push(message.tunnelId);
      if (message.type === 'spawn') spawnedCallers.push(second.pid);
    });
    const secondGate = waitForAnyChildMessage(second, ['lease-wait', 'created']);
    const secondDone = waitForChildMessage(second, 'done');
    await waitForChildMessage(second, 'started');
    assert.equal((await secondGate).type, 'lease-wait', 'the second process waits at the ownership lease before creating another ID');
    assert.equal(loadManagedTunnelState({ configDir: tmp }), null, 'the first caller has not published an origin before readiness');
    first.send({ type: 'ready' });
    const [a, b] = await Promise.all([firstDone, secondDone]);
    assert.equal(a.ok, true);
    assert.equal(b.ok, true);
    assert.equal(b.reused, true);
    assert.equal(a.tunnelId, spawning.tunnelId);
    assert.equal(b.tunnelId, a.tunnelId);
    const state = loadManagedTunnelState({ configDir: tmp });
    assert.equal(state.tunnel_id, a.tunnelId);
    assert.equal(state.origin, 'https://' + a.tunnelId + '-3456.usw2.devtunnels.ms');
    assert.equal(state.pid, first.pid);
    assert.deepEqual([...new Set(createdIds)], [a.tunnelId], 'both commands may ensure the same tunnel, but no replacement ID is generated');
    assert.deepEqual(spawnedCallers, [first.pid]);
  } finally {
    await Promise.all([stopFixtureChild(first), stopFixtureChild(second)]);
  }
});

test('stop waits for fresh host readiness and publication before changing desired_running', async () => {
  const tmp = fs.mkdtempSync(path.join(tempRoot, 'ctm-devtunnel-stop-queued-'));
  let notifySpawn;
  const spawned = new Promise((resolve) => { notifySpawn = resolve; });
  let hostOutput;
  const execFile = async (file, args) => {
    if (args[0] === '--version') return { stdout: 'devtunnel 1.0.1886\n', stderr: '' };
    if (args[0] === 'user' && args[1] === 'show') return { stdout: 'Logged in as fixture@example.com\n', stderr: '' };
    if (file === 'pgrep') throw Object.assign(new Error('pgrep: no process matched'), { code: 1, stdout: '' });
    if (file === 'ps' && args[0] === '-p') return { stdout: 'devtunnel host ctm-queued123 --host-header unchanged --origin-header unchanged\n', stderr: '' };
    return { stdout: '', stderr: '' };
  };
  const spawn = (file, args) => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter(); child.stderr = new EventEmitter(); child.pid = process.pid;
    const tunnelId = args[args.indexOf('host') + 1];
    hostOutput = () => child.stdout.emit('data', 'Connect via browser: https://' + tunnelId + '-3456.usw2.devtunnels.ms\n');
    notifySpawn();
    return child;
  };
  const options = { configDir: tmp, port: 3456, execFile, spawn, kill: () => {}, sleep: () => new Promise(setImmediate) };
  const starting = applyMicrosoftDevTunnelSetup({}, options);
  await spawned;
  assert.equal(loadManagedTunnelState({ configDir: tmp }), null, 'fresh setup has not published state before host readiness');
  let stoppedResolved = false;
  const stopping = stopMicrosoftDevTunnel(options).then((result) => { stoppedResolved = true; return result; });
  await new Promise(setImmediate);
  assert.equal(stoppedResolved, false);
  assert.equal(loadManagedTunnelState({ configDir: tmp }), null);
  hostOutput();
  const started = await starting;
  const stopped = await stopping;
  assert.equal(started.ok, true);
  assert.equal(stopped.ok, true);
  assert.equal(loadManagedTunnelState({ configDir: tmp }).desired_running, false);
});

test('failed lease admission leaves saved managed state byte-for-byte unchanged', async () => {
  const tmp = fs.mkdtempSync(path.join(tempRoot, 'ctm-devtunnel-lock-failure-'));
  seedManagedState(tmp, { tunnel_id: 'ctm-lockfailure123', origin: 'https://lockfailure-3456.usw2.devtunnels.ms', desired_running: true });
  const stateFile = path.join(tmp, 'microsoft-dev-tunnel', 'managed-tunnel.json');
  const before = fs.readFileSync(stateFile, 'utf8');
  fs.mkdirSync(path.join(tmp, 'microsoft-dev-tunnel', 'managed-tunnel.lock'));
  const result = await applyMicrosoftDevTunnelSetup({}, {
    configDir: tmp,
    lockWaitMs: 0,
    execFile: async () => { throw new Error('API work must not run without a lease'); },
  });
  assert.equal(result.ok, false);
  assert.equal(result.error_code, 'devtunnel_connector_busy');
  assert.equal(fs.readFileSync(stateFile, 'utf8'), before);
});

test('startMicrosoftDevTunnelInstall upgrades an installed-but-outdated devtunnel', async () => {
  const tmp = fs.mkdtempSync(path.join(tempRoot, 'ctm-devtunnel-upgrade-'));
  const spawns = [];
  // Pretend devtunnel is installed but too old (1.0.1824 < 1.0.1886).
  const execFile = async (file, args) => {
    if (args[0] === '--version') return { stdout: 'devtunnel 1.0.1824\n', stderr: '' };
    if (args[0] === 'user' && args[1] === 'show') return { stdout: 'Not logged in.\n', stderr: '' };
    return { stdout: '', stderr: '' };
  };
  const spawn = (file, args) => {
    spawns.push([file, args.join(' ')]);
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.pid = 53000 + spawns.length;
    process.nextTick(() => child.emit('exit', 0, null));
    return child;
  };
  const result = await startMicrosoftDevTunnelInstall({ configDir: tmp, platform: 'darwin', execFile, spawn });
  assert.equal(result.ok, true);
  assert.notEqual(result.already_installed, true, 'outdated install is treated as actionable');
  assert.ok(spawns.some(([file, args]) => file === 'brew' && /upgrade --cask devtunnel/.test(args)),
    'runs brew upgrade for an outdated CLI');
});

// --- Dev Tunnel relay cluster pin ---
const PIN_ID = 'ctm-0123456789ab';
const PIN_USW3 = 'https://abcd1234-3456.usw3.devtunnels.ms';

test('clusterFromOrigin parses the relay cluster', () => {
  assert.equal(clusterFromOrigin(PIN_USW3), 'usw3');
  assert.equal(clusterFromOrigin(`${PIN_USW3}/m/`), 'usw3');
  assert.equal(clusterFromOrigin('https://abc-3456.use.devtunnels.ms'), 'use');
  assert.equal(clusterFromOrigin('https://abc-3456.usw2.devtunnels.ms/'), 'usw2');
  for (const bad of ['', null, undefined, 'garbage', 'https://abc-3456.usw3.example.com', 'https://devtunnels.ms', 'https://abc.devtunnels.ms']) {
    assert.equal(clusterFromOrigin(bad), '', String(bad));
  }
});

test('pinnedHostTunnelId pins only for the same tunnel with a parsable origin', () => {
  const prev = { tunnel_id: PIN_ID, origin: PIN_USW3 };
  assert.equal(pinnedHostTunnelId(PIN_ID, prev), `${PIN_ID}.usw3`);
  assert.equal(pinnedHostTunnelId(PIN_ID, null), PIN_ID);
  assert.equal(pinnedHostTunnelId(PIN_ID, {}), PIN_ID);
  assert.equal(pinnedHostTunnelId(PIN_ID, { tunnel_id: 'ctm-other', origin: PIN_USW3 }), PIN_ID);
  assert.equal(pinnedHostTunnelId(PIN_ID, { tunnel_id: PIN_ID, origin: 'nope' }), PIN_ID);
  assert.equal(pinnedHostTunnelId(PIN_ID, prev, { pinCluster: false }), PIN_ID);
  assert.equal(pinnedHostTunnelId(PIN_ID, prev, { cluster: 'use' }), `${PIN_ID}.use`);
  assert.equal(pinnedHostTunnelId(PIN_ID, prev, { cluster: 'bad cluster!' }), `${PIN_ID}.usw3`);
});

function pinSetup(t, prevState) {
  const tmp = fs.mkdtempSync(path.join(tempRoot, 'ctm-devtunnel-pin-test-'));
  const logs = [];
  const fsImpl = Object.create(fs);
  fsImpl.createWriteStream = (...args) => {
    const stream = fs.createWriteStream(...args);
    // Observe errors from creation, including failures before the test's after hook.
    const closed = new Promise((resolve) => stream.once('close', resolve));
    const completion = finished(stream, { cleanup: true }).then(() => null, (error) => error);
    logs.push({ stream, closed, completion });
    return stream;
  };
  t.after(async () => {
    const results = await Promise.all(logs.map(async ({ stream, closed, completion }) => {
      let endError;
      try {
        if (!stream.writableEnded && !stream.destroyed) stream.end();
      } catch (error) {
        endError = error;
        stream.destroy(error);
      }
      const error = await completion;
      await closed; // finished can reject on error before the descriptor closes.
      return endError || error;
    }));
    const errors = results.filter(Boolean);
    if (errors.length) throw new AggregateError(errors, 'pinSetup log stream teardown failed');
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  const dir = path.join(tmp, 'microsoft-dev-tunnel');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'managed-tunnel.json'), JSON.stringify({
    version: 1, pid: 0, desired_running: true, started_at: new Date().toISOString(), ...prevState,
  }));
  const spawned = [];
  const execFile = async (file, args) => {
    if (args[0] === 'user' && args[1] === 'show') return { stdout: 'Logged in as owner@example.com\n', stderr: '' };
    return { stdout: '', stderr: '' };
  };
  return { tmp, spawned, execFile, fs: fsImpl };
}

function pinFakeChild(pid, script) {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.pid = pid;
  process.nextTick(() => script(child));
  return child;
}
const pinReady = (child) => child.stdout.emit('data', `Connect via browser: ${PIN_USW3}\n`);

test('restore hosts the cluster-qualified id and keeps bare id in state and logs', async (t) => {
  const { tmp, spawned, execFile, fs: pinFs } = pinSetup(t, { tunnel_id: PIN_ID, origin: PIN_USW3 });
  const spawn = (file, args) => { spawned.push(args); return pinFakeChild(51001, pinReady); };
  const kills = [];
  const result = await restoreMicrosoftDevTunnelHost({
    configDir: tmp, port: 3456, execFile, spawn, fs: pinFs, kill: (p, s) => kills.push([p, s]),
  });
  assert.equal(result.ok, true);
  assert.deepEqual(spawned, [['host', `${PIN_ID}.usw3`, '--host-header', 'unchanged', '--origin-header', 'unchanged']]);
  const state = loadManagedTunnelState({ configDir: tmp });
  assert.equal(state.tunnel_id, PIN_ID);
  assert.equal(path.basename(state.log_path), `${PIN_ID}.devtunnel.log`);
  assert.equal(path.basename(state.error_log_path), `${PIN_ID}.devtunnel.err`);
  assert.equal(state.origin, PIN_USW3);
});

test('restore uses the bare id when there is no usable previous origin', async (t) => {
  const { tmp, spawned, execFile, fs: pinFs } = pinSetup(t, { tunnel_id: PIN_ID, origin: '' });
  const spawn = (file, args) => { spawned.push(args); return pinFakeChild(51002, pinReady); };
  await restoreMicrosoftDevTunnelHost({ configDir: tmp, port: 3456, execFile, spawn, fs: pinFs });
  assert.equal(spawned[0][1], PIN_ID);
});

test('restore uses the bare id when pinCluster is false', async (t) => {
  const { tmp, spawned, execFile, fs: pinFs } = pinSetup(t, { tunnel_id: PIN_ID, origin: PIN_USW3 });
  const spawn = (file, args) => { spawned.push(args); return pinFakeChild(51003, pinReady); };
  await restoreMicrosoftDevTunnelHost({ configDir: tmp, port: 3456, execFile, spawn, fs: pinFs, pinCluster: false });
  assert.equal(spawned[0][1], PIN_ID);
});

test('a failing pinned host start requires migration and records an event', async (t) => {
  const { tmp, spawned, execFile, fs: pinFs } = pinSetup(t, { tunnel_id: PIN_ID, origin: PIN_USW3 });
  const spawn = (file, args) => {
    spawned.push(args);
    return pinFakeChild(51004, (c) => { c.stderr.emit('data', 'Tunnel not found on cluster\n'); c.emit('exit', 1); });
  };
  const result = await restoreMicrosoftDevTunnelHost({
    configDir: tmp, port: 3456, execFile, spawn, fs: pinFs, kill: () => {},
  });
  assert.equal(result.ok, false);
  assert.equal(result.error_code, 'devtunnel_origin_migration_required');
  assert.equal(spawned.length, 1);
  assert.equal(spawned[0][1], `${PIN_ID}.usw3`);
  assert.match(result.error || '', /saved URL is preserved.*deliberate local migration/i, 'result error explains migration');
  const state = loadManagedTunnelState({ configDir: tmp });
  assert.equal(state.tunnel_id, PIN_ID);
  assert.equal(state.origin, PIN_USW3);
  const ev = state.host_events.find((e) => e.type === 'origin_migration_required');
  assert.ok(ev, 'origin_migration_required event recorded');
  assert.match(ev.detail, new RegExp(`${PIN_ID}\\.usw3.*saved origin is preserved.*deliberate local migration`, 'i'), 'event identifies the pinned origin and safe migration action');
  assert.doesNotMatch(ev.detail, /token|secret|password|authorization|credential|cookie|host_log_tail/i, 'event contains no secrets or raw host logs');
});

test('clusterPinFallback leaves unpinned and header failures on their existing path', async () => {
  const state = { tunnel_id: PIN_ID, origin: PIN_USW3 };
  const failure = new Error('host failed');
  const deps = {
    loadManagedTunnelState: () => state,
    appendManagedTunnelHostEvent: (event) => { throw new Error(`unexpected event: ${event.type}`); },
    isHeaderPassthroughHostFailure: (error) => error === failure,
  };
  assert.equal(await clusterPinFallback(new Error('host failed'), PIN_ID, {}, {
    ...deps,
    loadManagedTunnelState: () => ({ tunnel_id: PIN_ID, origin: '' }),
  }), null);
  assert.equal(await clusterPinFallback(failure, PIN_ID, {}, deps), null);
  assert.equal(await clusterPinFallback(failure, PIN_ID, { pinCluster: false }, deps), null);
  await assert.rejects(clusterPinFallback(new Error('host failed'), PIN_ID, {}, {
    ...deps,
    appendManagedTunnelHostEvent: async () => null,
  }), { code: 'devtunnel_origin_migration_required' });
});

test('the singleton census matches a cluster-qualified host command', () => {
  const { commandLooksLikeDevTunnelHost } = createDevTunnelSingleton({ fs, path });
  assert.equal(commandLooksLikeDevTunnelHost(`devtunnel host ${PIN_ID}.usw3 --host-header unchanged`, PIN_ID), true);
});

test('pinSetup cleanup waits for a real log stream whose open callback is held', async () => {
  let cleanup;
  const fixture = pinSetup({ after: (hook) => { cleanup = hook; } }, {});
  const logPath = path.join(fixture.tmp, 'microsoft-dev-tunnel', 'held-open.log');
  let releaseOpen;
  let observeOpen;
  const openObserved = new Promise((resolve) => { observeOpen = resolve; });
  const stream = (fixture.fs || fs).createWriteStream(logPath, {
    fs: {
      ...fs,
      open: (file, flags, mode, callback) => {
        fs.open(file, flags, mode, (error, fd) => {
          releaseOpen = () => callback(error, fd);
          observeOpen();
        });
      },
    },
  });
  // Observe real flush and descriptor closure, not a timer or synthetic log sink.
  let flushedBytes;
  let rootExistedAtClose;
  stream.on('finish', () => { if (fs.existsSync(logPath)) flushedBytes = fs.readFileSync(logPath, 'utf8'); });
  stream.on('close', () => { rootExistedAtClose = fs.existsSync(fixture.tmp); });
  const streamSettled = finished(stream, { cleanup: true }).then(() => null, (error) => error);
  let cleanupSettled;
  try {
    stream.write('pending real log bytes\n');
    await openObserved;
    assert.equal(stream.pending, true);
    cleanupSettled = Promise.resolve(cleanup());
    assert.equal(fs.existsSync(fixture.tmp), true, 'fixture root must remain while log open is unresolved');
    assert.equal(stream.closed, false);
  } finally {
    // Release even on RED so no held descriptor/open operation survives the case.
    if (!stream.writableEnded) stream.end();
    if (releaseOpen) releaseOpen();
    assert.equal(await streamSettled, null);
    if (cleanupSettled) await cleanupSettled;
    fs.rmSync(fixture.tmp, { recursive: true, force: true });
  }
  assert.equal(flushedBytes, 'pending real log bytes\n');
  assert.equal(rootExistedAtClose, true, 'fixture removes artifacts only after descriptor closure');
  assert.equal(stream.closed, true);
  assert.equal(fs.existsSync(fixture.tmp), false);
});

test('pinSetup cleanup closes all captured logs and reports a write error without removing artifacts', async () => {
  let cleanup;
  const fixture = pinSetup({ after: (hook) => { cleanup = hook; } }, {});
  const failure = Object.assign(new Error('controlled fixture log write failure'), { code: 'EIO' });
  const facade = fixture.fs || fs;
  const bad = facade.createWriteStream(path.join(fixture.tmp, 'bad.log'), {
    fs: { ...fs, write: (fd, buffer, offset, length, position, callback) => callback(failure) },
  });
  const goodPath = path.join(fixture.tmp, 'good.log');
  const good = facade.createWriteStream(goodPath);
  const badClosed = new Promise((resolve) => bad.once('close', resolve));
  const badSettled = finished(bad, { cleanup: true }).then(() => null, (error) => error);
  const goodSettled = finished(good, { cleanup: true }).then(() => null, (error) => error);
  try {
    good.write('other captured stream drains\n');
    bad.write('write fails\n');
    assert.equal(await badSettled, failure);
    await badClosed;
    await assert.rejects(Promise.resolve(cleanup()), (error) => {
      assert.ok(error instanceof AggregateError);
      assert.deepEqual(error.errors, [failure]);
      return true;
    });
    assert.equal(bad.closed, true);
    assert.equal(good.closed, true, 'a failed log does not bypass closure of its sibling');
    assert.equal(fs.existsSync(fixture.tmp), true, 'failed stream artifacts remain available for diagnosis');
    assert.equal(fs.readFileSync(goodPath, 'utf8'), 'other captured stream drains\n');
  } finally {
    if (!good.writableEnded) good.end();
    assert.equal(await goodSettled, null);
    await badClosed;
    fs.rmSync(fixture.tmp, { recursive: true, force: true });
  }
});

test('configured owner auth refuses rewritten-header fallback with an actionable code', async (t) => {
  const tmp = fs.mkdtempSync(path.join(tempRoot, 'ctm-devtunnel-owner-header-fallback-test-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const calls = [];
  let spawnCount = 0;
  const execFile = async (file, args) => {
    calls.push([file, args]);
    if (args[0] === '--version') return { stdout: 'devtunnel 1.0.0\n', stderr: '' };
    if (args[0] === 'user' && args[1] === 'show') return { stdout: 'Logged in as owner@example.com\n', stderr: '' };
    return { stdout: '', stderr: '' };
  };
  const spawn = (file, args) => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.pid = 48000 + spawnCount++;
    calls.push([file, args]);
    if (args.includes('--host-header')) {
      process.nextTick(() => {
        child.stderr.emit('data', 'An item with the same key has already been added. Key: host\n');
        child.emit('exit', 1);
      });
    } else {
      process.nextTick(() => {
        child.stdout.emit('data', 'Connect via browser: https://owner-fallback123-3456.usw2.devtunnels.ms\n');
      });
    }
    return child;
  };

  const result = await applyMicrosoftDevTunnelSetup({}, {
    configDir: tmp,
    port: 3456,
    execFile,
    spawn,
    ownerAuthConfigured: true,
  });

  assert.equal(result.ok, false);
  assert.equal(result.error_code, 'owner_tunnel_header_passthrough_required');
  const hostCalls = calls.filter(([, args]) => args[0] === 'host');
  assert.equal(hostCalls.length, 1, 'owner auth must not retry with default rewritten headers');
  assert.deepEqual(hostCalls[0][1].slice(-4), ['--host-header', 'unchanged', '--origin-header', 'unchanged']);
});

test('configured owner auth replaces an adopted default-header host with passthrough headers', async (t) => {
  const tmp = fs.mkdtempSync(path.join(tempRoot, 'ctm-devtunnel-owner-header-adoption-test-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const setupDir = path.join(tmp, 'microsoft-dev-tunnel');
  fs.mkdirSync(setupDir, { recursive: true });
  fs.writeFileSync(path.join(setupDir, 'managed-tunnel.json'), JSON.stringify({
    version: 1,
    pid: process.pid,
    tunnel_id: 'ctm-owner-defaultheader123',
    desired_running: true,
    host_header_mode: 'default',
    header_passthrough: false,
    origin: 'https://owner-defaultheader123-3456.usw2.devtunnels.ms',
    mobile_url: 'https://owner-defaultheader123-3456.usw2.devtunnels.ms/m/',
    started_at: new Date().toISOString(),
  }));
  const calls = [];
  const kills = [];
  let hostRunning = true;
  const execFile = async (file, args) => {
    calls.push([file, args]);
    if (args[0] === '--version') return { stdout: 'devtunnel 1.0.0\n', stderr: '' };
    if (args[0] === 'user' && args[1] === 'show') return { stdout: 'Logged in as owner@example.com\n', stderr: '' };
    if (file === 'pgrep') {
      return { stdout: hostRunning ? `${process.pid}\n` : '', stderr: '' };
    }
    if (file === 'ps' && args[0] === '-o') {
      return { stdout: hostRunning ? `${process.pid} 1 00:00:05 devtunnel host ctm-owner-defaultheader123\n` : '', stderr: '' };
    }
    if (file === 'ps') return { stdout: hostRunning ? 'devtunnel host ctm-owner-defaultheader123\n' : '', stderr: '' };
    if (args[0] === 'access' && args[1] === 'list') {
      return { stdout: '{"accessControlEntries":[{"subjects":["anonymous"],"scopes":["connect"],"accessType":"allow"}]}\n', stderr: '' };
    }
    return { stdout: '', stderr: '' };
  };
  const spawn = (file, args) => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.pid = 49002;
    calls.push([file, args]);
    process.nextTick(() => {
      child.stdout.emit('data', 'Connect via browser: https://owner-defaultheader123-3456.usw2.devtunnels.ms\n');
    });
    return child;
  };

  const result = await applyMicrosoftDevTunnelSetup({}, {
    configDir: tmp,
    port: 3456,
    execFile,
    spawn,
    kill: (pid, signal) => {
      kills.push([pid, signal]);
      hostRunning = false;
    },
    ownerAuthConfigured: true,
  });

  assert.equal(result.ok, true);
  assert.equal(result.reused, false, 'the default-header host must not be adopted');
  assert.equal(result.tunnel_id, 'ctm-owner-defaultheader123');
  assert.equal(result.origin, 'https://owner-defaultheader123-3456.usw2.devtunnels.ms');
  assert.ok(kills.length > 0, 'the incompatible host is stopped before replacement');
  const hostCall = calls.find(([, args]) => args[0] === 'host');
  assert.ok(hostCall);
  assert.deepEqual(hostCall[1].slice(-4), ['--host-header', 'unchanged', '--origin-header', 'unchanged']);
  assert.equal(result.managed_tunnel.host_header_mode, 'passthrough');
});

test('a process log stream that errors is reported once and never crashes the host start', async (t) => {
  const { Writable } = require('node:stream');
  const warningTag = '[devtunnel] process log unavailable:';
  const warnings = [];
  const realWarn = console.warn;
  console.warn = (...args) => { warnings.push(args); };
  t.after(() => { console.warn = realWarn; });

  async function hostStart({ failLogs }) {
    const tmp = fs.mkdtempSync(path.join(tempRoot, 'ctm-devtunnel-log-stream-error-test-'));
    const fsImpl = Object.create(fs);
    const streams = [];
    const streamPaths = new Map();
    const streamClosures = [];
    fsImpl.createWriteStream = (filePath, options) => {
      const stream = failLogs
        ? new Writable({ write(chunk, encoding, callback) { callback(); } })
        : fs.createWriteStream(filePath, options);
      streams.push(stream);
      streamPaths.set(filePath, stream);
      const closed = stream.closed
        ? Promise.resolve()
        : new Promise((resolve) => stream.once('close', resolve));
      streamClosures.push({ stream, closed });
      if (failLogs) {
        // Same shape as a log directory removed or a full disk: destroy(error) with no listener throws.
        process.nextTick(() => stream.destroy(Object.assign(new Error(`ENOENT: no such file or directory, open '${filePath}'`), { code: 'ENOENT' })));
      }
      return stream;
    };
    let closePromise = null;
    const closeStreams = () => {
      if (closePromise) return closePromise;
      closePromise = (async () => {
        streamClosures.forEach(({ stream }) => {
          if (!stream.destroyed && !stream.writableEnded) stream.end();
        });
        await Promise.all(streamClosures.map(({ closed }) => closed));
      })();
      return closePromise;
    };
    t.after(async () => {
      await closeStreams();
      fs.rmSync(tmp, { recursive: true, force: true });
    });
    const execFile = async (file, args) => {
      if (args[0] === '--version') return { stdout: 'devtunnel 1.0.0\n', stderr: '' };
      if (args[0] === 'user' && args[1] === 'show') return { stdout: 'Logged in as owner@example.com\n', stderr: '' };
      return { stdout: '', stderr: '' };
    };
    const spawn = () => {
      const child = new EventEmitter();
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.pid = 43211;
      // Emit after the streams have errored and been destroyed: later writes must be skipped.
      setImmediate(() => {
        child.stdout.emit('data', 'Hosting port 3456 at https://logerr123-3456.usw2.devtunnels.ms/ and inspect it at https://logerr123-3456-inspect.usw2.devtunnels.ms/\n');
      });
      return child;
    };
    const result = await applyMicrosoftDevTunnelSetup({}, { configDir: tmp, port: 3456, execFile, spawn, fs: fsImpl });
    clearMicrosoftDevTunnelTraffic();
    return { result, streams, streamPaths, closeStreams, tmp };
  }

  function assertOneWarningForEachOwnedPath(events, ownedPaths) {
    const counts = new Map(Array.from(ownedPaths, (filePath) => [filePath, []]));
    for (const args of events) {
      if (args[0] === warningTag && counts.has(args[1])) counts.get(args[1]).push(args);
    }
    for (const [filePath, matching] of counts) {
      assert.equal(matching.length, 1, `${filePath} should have exactly one warning`);
      assert.equal(matching[0][2], 'ENOENT', `${filePath} warning should preserve the error code`);
    }
  }

  const healthy = await hostStart({ failLogs: false });
  const warningsBefore = warnings.length;
  const broken = await hostStart({ failLogs: true });

  assert.equal(healthy.result.ok, true);
  assert.equal(broken.result.ok, healthy.result.ok);
  for (const key of ['origin', 'mobile_url', 'inspect_url']) {
    assert.equal(broken.result[key], healthy.result[key], key);
  }
  assert.equal(broken.streams.length, 2, 'host out/err log streams were opened through the injected fs');
  assert.ok(broken.streams.every((stream) => stream.destroyed), 'errored log streams are destroyed, not written to');
  const expectedLogPaths = [
    broken.result.managed_tunnel.log_path,
    broken.result.managed_tunnel.error_log_path,
  ];
  assert.ok(expectedLogPaths.every((logPath) => typeof logPath === 'string' && logPath.length > 0), 'broken host returns both log paths');
  assert.equal(new Set(expectedLogPaths).size, 2, 'host stdout and stderr log paths are distinct');
  const ownedPaths = new Set(broken.streamPaths.keys());
  assert.equal(ownedPaths.size, 2, 'each injected stream has its own owned path');
  assert.ok(Array.from(ownedPaths).every((filePath) => /devtunnel\.(log|err)$/.test(filePath)));

  // End healthy real streams and await closure before checking warnings or allowing the temp dirs
  // to be removed by t.after; failed streams already have error listeners and are closed as well.
  await Promise.all([healthy.closeStreams(), broken.closeStreams()]);
  const unrelatedPath = path.join(healthy.tmp, 'microsoft-dev-tunnel', 'background.dev-tunnel.log');
  console.warn(warningTag, unrelatedPath, 'ENOENT');
  const events = warnings.slice(warningsBefore);
  assertOneWarningForEachOwnedPath(events, ownedPaths);
  assert.ok(events.some((args) => args[0] === warningTag && args[1] === unrelatedPath), 'the unrelated late warning was captured');
  const firstOwnedPath = ownedPaths.values().next().value;
  assert.throws(() => assertOneWarningForEachOwnedPath(
    events.concat([[warningTag, firstOwnedPath, 'ENOENT']]), ownedPaths
  ), /exactly one warning/, 'an additional warning for an owned path fails the per-path assertion');
  assert.deepEqual([...ownedPaths].sort(), [...expectedLogPaths].sort(), 'the owned stream paths are the returned host log paths');
});

// --- (devtunnel egress truth): the per-tunnel vendor meter. It rides
// the SAME watchdog tick and the same ≥30 min gate as the account meter, and a failed read is
// reported once per distinct failure — the tick retries every 30 min, so 48 identical lines a day
// is exactly the noise the recovery latch removed. ------------------------------------------

// A synthetic `devtunnel show -j` output.
const SAMPLE_SHOW_JSON = '{"tunnel":{"tunnelId":"ctm-quota123.usw2","hostConnections":1,'
  + '"clientConnections":0,"labels":[],"tunnelExpiration":"30 days","description":"",'
  + '"currentUploadRate":"0 MB/s (limit: 0 MB/s)","currentDownloadRate":"0 MB/s (limit: 0 MB/s)",'
  + '"uploadTotal":"80 MB","downloadTotal":"13000 MB","ports":[{"portNumber":3456,"protocol":"http",'
  + '"portUri":"https://quota123-3456.usw2.devtunnels.ms/","status":"0 client connections"}],"accessControl":[]}}';

test('readMicrosoftTunnelMeter runs `devtunnel show <id> -j` and returns the parsed meter', async () => {
  const calls = [];
  const execFile = async (file, args) => {
    calls.push([file, args.join(' ')]);
    if (args.join(' ') === 'show ctm-quota123 -j') return { stdout: SAMPLE_SHOW_JSON, stderr: '' };
    throw new Error(`unexpected CLI call: ${args.join(' ')}`);
  };
  const warns = [];
  const at = Date.parse('2026-10-19T02:00:00Z');
  const meter = await readMicrosoftTunnelMeter('ctm-quota123', { execFile, now: () => at, warn: (...args) => warns.push(args) });
  assert.deepEqual(calls, [['devtunnel', 'show ctm-quota123 -j']]);
  assert.deepEqual(meter, { download_bytes: 13000000000, upload_bytes: 80000000, checked_at: new Date(at).toISOString() });
  assert.deepEqual(warns, [], 'a good read reports nothing');

  // No tunnel id → no CLI call at all.
  assert.equal(await readMicrosoftTunnelMeter('', { execFile, now: () => at, warn: () => {} }), null);
  assert.equal(calls.length, 1);

  // A CLI failure and an unparseable body both return null (the caller keeps its last value) and
  // are REPORTED — once per distinct message, not once per tick.
  const failing = async () => { throw Object.assign(new Error('show failed'), { stderr: 'Command failed: devtunnel show' }); };
  const failWarns = [];
  const warn = (...args) => failWarns.push(args);
  assert.equal(await readMicrosoftTunnelMeter('ctm-quota123', { execFile: failing, now: () => at, warn }), null);
  assert.equal(await readMicrosoftTunnelMeter('ctm-quota123', { execFile: failing, now: () => at, warn }), null);
  assert.equal(failWarns.length, 1, 'the same failure is reported once, not per tick');
  assert.equal(failWarns[0][1], 'Command failed: devtunnel show');
  const garbageWarns = [];
  assert.equal(await readMicrosoftTunnelMeter('ctm-quota123', {
    execFile: async () => ({ stdout: 'garbage', stderr: '' }), now: () => at, warn: (...args) => garbageWarns.push(args),
  }), null);
  assert.equal(garbageWarns.length, 1, 'unparseable output is reported');
  // A good read clears the latch, so a LATER failure is reported again.
  const mixedWarns = [];
  const mixedWarn = (...args) => mixedWarns.push(args);
  await readMicrosoftTunnelMeter('ctm-quota123', { execFile, now: () => at, warn: mixedWarn });
  await readMicrosoftTunnelMeter('ctm-quota123', { execFile: failing, now: () => at, warn: mixedWarn });
  assert.equal(mixedWarns.length, 1);
});

test('the watchdog reads the vendor meter on the same ≥30 min gate and keeps the last value on failure', async () => {
  const tmp = fs.mkdtempSync(path.join(tempRoot, 'ctm-devtunnel-vendor-meter-test-'));
  writeManagedTunnelState(tmp);
  writeLoginState(tmp);
  const showCalls = [];
  let showFails = false;
  const execFile = async (file, args) => {
    if (file === 'ps') return { stdout: 'devtunnel host ctm-quota123 --host-header unchanged --origin-header unchanged\n', stderr: '' };
    if (args[0] === 'user' && args[1] === 'show') return { stdout: 'Logged in as owner@example.com\n', stderr: '' };
    if (args.join(' ') === 'limits -j') return { stdout: SAMPLE_LIMITS_JSON, stderr: '' };
    if (args[0] === 'show') {
      showCalls.push(args.join(' '));
      if (showFails) throw Object.assign(new Error('show failed'), { stderr: 'Command failed: devtunnel show' });
      return { stdout: SAMPLE_SHOW_JSON, stderr: '' };
    }
    return { stdout: '', stderr: '' };
  };

  const T0 = Date.parse('2026-04-01T00:00:00Z');
  const first = await checkMicrosoftDevTunnelAvailability({ configDir: tmp, port: 3456, now: () => T0, execFile });
  assert.equal(first.ok, true);
  assert.deepEqual(showCalls, ['show ctm-quota123 -j'], 'the first tick reads the per-tunnel meter exactly once');
  const persisted = loadManagedTunnelState({ configDir: tmp });
  assert.deepEqual(persisted.vendor_meter, {
    download_bytes: 13000000000,
    upload_bytes: 80000000,
    checked_at: new Date(T0).toISOString(),
  }, 'the meter is persisted in managed-tunnel.json');

  // 10 min later — inside the interval — no new read.
  await checkMicrosoftDevTunnelAvailability({ configDir: tmp, port: 3456, now: () => T0 + 10 * 60_000, execFile });
  assert.equal(showCalls.length, 1, 'a tick inside the 30 min interval does not re-read the meter');

  // 31 min later the interval elapsed — read again.
  await checkMicrosoftDevTunnelAvailability({ configDir: tmp, port: 3456, now: () => T0 + 31 * 60_000, execFile });
  assert.equal(showCalls.length, 2, 'a tick past the interval re-reads the meter');

  // A failing read leaves the persisted meter exactly as it was (never wiped, never zeroed).
  const before = loadManagedTunnelState({ configDir: tmp }).vendor_meter;
  showFails = true;
  const failed = await checkMicrosoftDevTunnelAvailability({ configDir: tmp, port: 3456, now: () => T0 + 70 * 60_000, execFile });
  assert.equal(failed.ok, true, 'a failed meter read does not throw or fail the tick');
  assert.equal(showCalls.length, 3, 'the failed read was attempted');
  assert.deepEqual(loadManagedTunnelState({ configDir: tmp }).vendor_meter, before, 'the previous meter is kept');
});

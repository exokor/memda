'use strict';

const assert = require('assert');
const { execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const test = require('node:test');
const { sanitizedGitEnv } = require('../../../tools/git-test-env');
const { requireGitObject } = require('../tests/helpers/git-history');

const health = require('../lib/codex-launch-health');
const launchWait = require('../lib/codex-mcp-launch-wait');
const launchPlanWorker = require('../lib/launch-plan-worker');

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-codex-launch-mcp-gate-'));
}

// prepareLaunchPlan's cliResolution path caches lookups for the 'codex' binary name against a
// real cache file when given a bare command; using an explicit executable PATH (containing '/')
// takes the direct fs.accessSync branch instead, so these DI-only wiring tests never touch the
// real agent-cli-cache and are independent of whatever codex/claude binaries happen to be on the
// host running this suite.
function makeFakeCodexBinary(dir) {
  const binPath = path.join(dir, 'codex');
  fs.writeFileSync(binPath, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  return binPath;
}

// ---------------------------------------------------------------------------
// mcpReadinessGate
// ---------------------------------------------------------------------------

test('mcpReadinessGate: both probes healthy on the first round -> ready immediately, one call each', async () => {
  let gatewayCalls = 0;
  let memdaCalls = 0;
  const result = await health.mcpReadinessGate({
    probeGateway: async () => { gatewayCalls += 1; return true; },
    probeMemda: async () => { memdaCalls += 1; return true; },
    sleep: async () => { throw new Error('must not sleep on the healthy path'); },
  });
  assert.deepEqual(result, { ready: true, waitedMs: 0, failing: [] });
  assert.equal(gatewayCalls, 1);
  assert.equal(memdaCalls, 1);
});

test('mcpReadinessGate: gateway recovers after three polls', async () => {
  let now = 0;
  const sleeps = [];
  let gatewayCalls = 0;
  const result = await health.mcpReadinessGate({
    probeGateway: async () => {
      gatewayCalls += 1;
      return gatewayCalls > 3; // fails 3 times, healthy on the 4th round
    },
    probeMemda: async () => true,
    now: () => now,
    sleep: async (ms) => { sleeps.push(ms); now += ms; },
    maxWaitMs: 15000,
    pollMs: 1000,
  });
  assert.equal(result.ready, true);
  assert.equal(result.failing.length, 0);
  assert.equal(result.waitedMs, 3000, 'waited ~3*pollMs before the round that finally saw both healthy');
  assert.deepEqual(sleeps, [1000, 1000, 1000]);
});

test('mcpReadinessGate: never recovers -> ready:false at maxWaitMs, failing lists the right servers, never throws', async () => {
  let now = 0;
  const result = await health.mcpReadinessGate({
    probeGateway: async () => false,
    probeMemda: async () => { throw new Error('boom, memda probe explodes'); },
    now: () => now,
    sleep: async (ms) => { now += ms; },
    maxWaitMs: 3000,
    pollMs: 1000,
  });
  assert.equal(result.ready, false);
  assert.equal(result.waitedMs, 3000);
  assert.deepEqual(result.failing.sort(), ['gateway', 'memda']);
});

test('mcpReadinessGate: only the gateway is down -> failing reports just gateway', async () => {
  let now = 0;
  const result = await health.mcpReadinessGate({
    probeGateway: async () => false,
    probeMemda: async () => true,
    now: () => now,
    sleep: async (ms) => { now += ms; },
    maxWaitMs: 1000,
    pollMs: 500,
  });
  assert.equal(result.ready, false);
  assert.deepEqual(result.failing, ['gateway']);
});

test('mcpReadinessGate: default probes (no DI) never throw even when nothing is listening', async () => {
  const result = await health.mcpReadinessGate({
    maxWaitMs: 0,
    // Default probes at a decoy port that refuses the connection immediately (nothing listens on
    // 127.0.0.1:1), so the probe settles on its own error rather than on its deadline. The probe
    // timeout is left at production's own default (MCP_READINESS_PROBE_TIMEOUT_MS = 300,
    // lib/codex-launch-health.js:19). Never touches 3456/3457/3458 (project rule: tests use
    // DI-injected probes, no real HTTP against the reserved ports -- this is the one default-probe
    // smoke test and it targets a decoy port, not a live one).
    probeGateway: () => health._internals.defaultMcpGatewayProbe({ env: { MEMDA_MCP_GATEWAY_PORT: '1' } }),
    probeMemda: () => health._internals.defaultMemdaReadinessProbe({ memdaPort: 1 }),
  });
  assert.equal(result.ready, false);
  assert.deepEqual(result.failing.sort(), ['gateway', 'memda']);
});

// ---------------------------------------------------------------------------
// Wiring pin: launch-plan-worker attaches mcpDegradedAtLaunch
// ---------------------------------------------------------------------------

test('launch-plan-worker wiring: healthy codex launch has no mcpDegradedAtLaunch', async () => {
  const dir = makeTempDir();
  fs.mkdirSync(path.join(dir, '.codex'), { recursive: true });
  const plan = await launchPlanWorker.prepareLaunchPlan({
    cmd: makeFakeCodexBinary(dir),
    args: ['--dummy'],
    cwd: dir,
    homeDir: dir,
    env: { HOME: dir },
    skipProjectConfig: true,
    skipSkillRepair: true,
    codexTransportGuard: false,
    probeMcpGateway: async () => true,
    probeMemdaMcp: async () => true,
  });
  assert.equal(plan.mcpDegradedAtLaunch, undefined);
  assert.deepEqual(plan.maintenance.codexHealth.mcpReadinessGate.failing, []);
});

test('launch-plan-worker wiring: degraded codex launch attaches mcpDegradedAtLaunch and still spawns', async () => {
  const dir = makeTempDir();
  fs.mkdirSync(path.join(dir, '.codex'), { recursive: true });
  const plan = await launchPlanWorker.prepareLaunchPlan({
    cmd: makeFakeCodexBinary(dir),
    args: ['--dummy'],
    cwd: dir,
    homeDir: dir,
    env: { HOME: dir },
    skipProjectConfig: true,
    skipSkillRepair: true,
    codexTransportGuard: false,
    probeMcpGateway: async () => false,
    probeMemdaMcp: async () => false,
  });
  assert.deepEqual(plan.mcpDegradedAtLaunch.sort(), ['gateway', 'memda']);
  assert.equal(plan.blockReason, null, 'the gate never blocks the launch, only marks it degraded');
  assert.equal(plan.maintenance.codexHealth.mcpReadinessGate.waitedMs, 0,
    'the worker now does exactly one probe round -- the wait moves server-side');
});

test('launch-plan-worker wiring: hermetic env caps the gate at a single round, no real 15s wait', async () => {
  const dir = makeTempDir();
  fs.mkdirSync(path.join(dir, '.codex'), { recursive: true });
  // Mechanism, not elapsed time: a real 15s poll wait would show up as MORE than
  // one probe call per gate (mcpReadinessGate polls in rounds) and a nonzero waitedMs --
  // assert those directly instead of racing a 2000ms wall-clock bound against CI/host
  // scheduling jitter.
  let gatewayCalls = 0;
  let memdaCalls = 0;
  const plan = await launchPlanWorker.prepareLaunchPlan({
    cmd: makeFakeCodexBinary(dir),
    args: ['--dummy'],
    cwd: dir,
    homeDir: dir,
    env: { HOME: dir, CTM_TEST_HERMETIC: '1' },
    skipProjectConfig: true,
    skipSkillRepair: true,
    codexTransportGuard: false,
    probeMcpGateway: async () => { gatewayCalls += 1; return false; },
    probeMemdaMcp: async () => { memdaCalls += 1; return false; },
  });
  assert.equal(gatewayCalls, 1, 'hermetic env must never poll for up to 15s: exactly one gateway probe round');
  assert.equal(memdaCalls, 1, 'hermetic env must never poll for up to 15s: exactly one memda probe round');
  assert.equal(plan.maintenance.codexHealth.mcpReadinessGate.waitedMs, 0,
    'hermetic env must never poll for up to 15s: the gate waits zero ms');
  assert.deepEqual(plan.mcpDegradedAtLaunch.sort(), ['gateway', 'memda']);
});

// ---------------------------------------------------------------------------
// awaitCodexMcpReadiness -- the server-side bounded wait the worker's single probe
// round (above) hands off to. Pure DI (injected now/sleep/probes), same "never throws" contract
// as mcpReadinessGate.
// ---------------------------------------------------------------------------

test('awaitCodexMcpReadiness: skipped when initial.ready is true -- no probe, no sleep', async () => {
  const result = await launchWait.awaitCodexMcpReadiness({
    initial: { ready: true, waitedMs: 0, failing: [] },
    probeGateway: async () => { throw new Error('must not probe when already ready'); },
    probeMemda: async () => { throw new Error('must not probe when already ready'); },
    sleep: async () => { throw new Error('must not sleep when already ready'); },
  });
  assert.deepEqual(result, { ready: true, waitedMs: 0, failing: [], outcome: 'skipped' });
});

test('awaitCodexMcpReadiness: ready on round 3 -- outcome:ready, waitedMs ~= 2*pollMs, onProgress fires once at >=2000', async () => {
  let now = 0;
  let gatewayCalls = 0;
  const progressCalls = [];
  const result = await launchWait.awaitCodexMcpReadiness({
    initial: { ready: false, waitedMs: 0, failing: ['gateway'] },
    probeGateway: async () => { gatewayCalls += 1; return gatewayCalls >= 3; },
    probeMemda: async () => true,
    now: () => now,
    sleep: async (ms) => { now += ms; },
    maxWaitMs: 15000,
    pollMs: 1000,
    onProgress: (info) => progressCalls.push(info),
  });
  assert.equal(result.outcome, 'ready');
  assert.equal(result.ready, true);
  assert.equal(result.waitedMs, 2000, 'ready on the round that lands at 2*pollMs');
  assert.deepEqual(result.failing, []);
  assert.equal(progressCalls.length, 1, 'onProgress must fire exactly once');
  assert.ok(progressCalls[0].waitedMs >= 2000);
});

test('awaitCodexMcpReadiness: never recovers -- outcome:degraded, waitedMs === maxWaitMs, onProgress fires at 2000 and each 5000-multiple, never twice', async () => {
  let now = 0;
  const progressCalls = [];
  const result = await launchWait.awaitCodexMcpReadiness({
    initial: { ready: false, waitedMs: 0, failing: ['gateway', 'memda'] },
    probeGateway: async () => false,
    probeMemda: async () => false,
    now: () => now,
    sleep: async (ms) => { now += ms; },
    maxWaitMs: 12000,
    pollMs: 1000,
    onProgress: (info) => progressCalls.push(info),
  });
  assert.equal(result.outcome, 'degraded');
  assert.equal(result.ready, false);
  assert.equal(result.waitedMs, 12000);
  assert.deepEqual(result.failing.sort(), ['gateway', 'memda']);
  assert.deepEqual(progressCalls.map((c) => c.waitedMs), [2000, 5000, 10000],
    'first threshold at 2000, then each 5000-multiple <= maxWaitMs, never twice for the same one');
});

test('awaitCodexMcpReadiness: throwing probes resolve as failing, the wait itself never rejects', async () => {
  let now = 0;
  const result = await launchWait.awaitCodexMcpReadiness({
    initial: { ready: false, waitedMs: 0, failing: ['gateway'] },
    probeGateway: async () => { throw new Error('boom, gateway probe explodes'); },
    probeMemda: async () => { throw new Error('boom, memda probe explodes'); },
    now: () => now,
    sleep: async (ms) => { now += ms; },
    maxWaitMs: 1000,
    pollMs: 500,
  });
  assert.equal(result.outcome, 'degraded');
  assert.deepEqual(result.failing.sort(), ['gateway', 'memda']);
});

// ---------------------------------------------------------------------------
// startup_failed quarantine with its own (shorter) TTL
// ---------------------------------------------------------------------------

test('RED-FIRST: the pre-fix source does not classify startup_failed as auto-disableable', (t) => {
  if (!requireGitObject('0000000', t)) return;
  const baseSource = execFileSync('git', ['show', '0000000:' + path.relative(path.join(__dirname, '..', '..', '..'), require.resolve('../lib/codex-launch-health.js')).split(path.sep).join('/')], { env: sanitizedGitEnv(), cwd: path.join(__dirname, '..', '..', '..'), encoding: 'utf8' });
  const match = baseSource.match(/function shouldAutoDisableFailure\(failure\)\s*\{\s*return \[([^\]]+)\]/);
  assert.ok(match, 'expected to find shouldAutoDisableFailure in the base commit');
  assert.ok(!match[1].includes('startup_failed'), 'the pre-fix source must NOT quarantine startup_failed (this is the regression this WP fixes)');
});

test('startup_failed is quarantined within its 5-minute TTL and expires after it; auth classes stay at 10min', () => {
  const dir = makeTempDir();
  const codexDir = path.join(dir, '.codex');
  fs.mkdirSync(codexDir, { recursive: true });
  fs.writeFileSync(path.join(codexDir, 'config.toml'), `
[mcp_servers.example-search_default]
url = "https://mcp.example-search.example/mcp"

[mcp_servers.slack]
url = "https://mcp.slack.com/mcp"

[mcp_servers."memda"]
command = "/usr/bin/node"
args = ["/tmp/memda.js"]
enabled = true
`, 'utf8');

  const settings = {};
  const dbModule = {
    getSetting(key, fallback) { return Object.prototype.hasOwnProperty.call(settings, key) ? settings[key] : fallback; },
    setSetting(key, value) { settings[key] = value; },
  };

  health.recordCodexMcpFailuresFromOutput(
    'MCP client for `example-search_default` failed to start: connection refused (ECONNREFUSED).',
    { dbModule, now: 1000 },
  );
  health.recordCodexMcpFailuresFromOutput(
    'The slack MCP server is not logged in. Run `codex mcp login slack`.',
    { dbModule, now: 1000 },
  );
  assert.equal(settings[health.MCP_FAILURE_SETTING]['example-search_default'].reason, 'startup_failed');

  const withinStartupTtl = health.applyLearnedMcpFailureOverrides(['resume', 'thread-id'], {
    codexHome: codexDir, dbModule, now: 1000 + health.QUARANTINE_TTL_STARTUP_MS - 1000,
  });
  assert.deepEqual(withinStartupTtl.disabled.map(d => d.server).sort(), ['example-search_default', 'slack']);
  assert.ok(withinStartupTtl.args.includes('mcp_servers.example-search_default.enabled=false'));

  const afterStartupTtl = health.applyLearnedMcpFailureOverrides(['resume', 'thread-id'], {
    codexHome: codexDir, dbModule, now: 1000 + health.QUARANTINE_TTL_STARTUP_MS + 1000,
  });
  assert.deepEqual(afterStartupTtl.disabled.map(d => d.server), ['slack'], 'startup_failed expired at 5min; the auth class (10min TTL) is still quarantined');
  assert.ok(!afterStartupTtl.args.some(arg => String(arg).includes('example-search_default.enabled=false')));

  const afterAuthTtl = health.applyLearnedMcpFailureOverrides(['resume', 'thread-id'], {
    codexHome: codexDir, dbModule, now: 1000 + health.MCP_FAILURE_TTL_MS + 1000,
  });
  assert.deepEqual(afterAuthTtl.disabled, [], 'auth class expired at its own 10min TTL');
});

test('memda is never auto-disabled by either quarantine class', () => {
  const dir = makeTempDir();
  const codexDir = path.join(dir, '.codex');
  fs.mkdirSync(codexDir, { recursive: true });
  fs.writeFileSync(path.join(codexDir, 'config.toml'), `
[mcp_servers."memda"]
command = "/usr/bin/node"
args = ["/tmp/memda.js"]
enabled = true
`, 'utf8');
  const settings = {};
  const dbModule = {
    getSetting(key, fallback) { return Object.prototype.hasOwnProperty.call(settings, key) ? settings[key] : fallback; },
    setSetting(key, value) { settings[key] = value; },
  };
  health.recordCodexMcpFailuresFromOutput(
    'MCP client for `memda` failed to start: connection refused (ECONNREFUSED).',
    { dbModule, now: 0 },
  );
  const result = health.applyLearnedMcpFailureOverrides(['resume'], { codexHome: codexDir, dbModule, now: 0 });
  assert.deepEqual(result.disabled, []);
});

test('CTM_CODEX_MCP_AUTO_DISABLE=0 kill switch disables BOTH quarantine classes', () => {
  const dir = makeTempDir();
  const codexDir = path.join(dir, '.codex');
  fs.mkdirSync(codexDir, { recursive: true });
  fs.writeFileSync(path.join(codexDir, 'config.toml'), `
[mcp_servers.example-search_default]
url = "https://mcp.example-search.example/mcp"

[mcp_servers.slack]
url = "https://mcp.slack.com/mcp"
`, 'utf8');
  const settings = {};
  const dbModule = {
    getSetting(key, fallback) { return Object.prototype.hasOwnProperty.call(settings, key) ? settings[key] : fallback; },
    setSetting(key, value) { settings[key] = value; },
  };
  health.recordCodexMcpFailuresFromOutput(
    'MCP client for `example-search_default` failed to start: connection refused (ECONNREFUSED).',
    { dbModule, now: 0 },
  );
  health.recordCodexMcpFailuresFromOutput(
    'The slack MCP server is not logged in. Run `codex mcp login slack`.',
    { dbModule, now: 0 },
  );
  const result = health.applyLearnedMcpFailureOverrides(['resume'], {
    codexHome: codexDir, dbModule, now: 0, env: { CTM_CODEX_MCP_AUTO_DISABLE: '0' },
  });
  assert.deepEqual(result.disabled, []);
  assert.equal(result.skipped, 'disabled_by_env');
});

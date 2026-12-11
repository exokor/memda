'use strict';
// The ctm-chrome MOUNT on a delegated worker's launch.
//
//   Argv snapshots for claude / codex / dsh, with and without `browser: true`
//   A codex browser worker's EFFECTIVE `mcp_servers` is exactly `{ ctm-chrome }`
//   The default worker argv is byte-for-byte unchanged when the mount is absent
//   The argv carries the token PATH and never the token bytes
//
// The mount is built by lib/chrome-door/mount.js (the same helper the delegate path calls); these
// tests never spawn a worker and never touch a real Chrome.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { resolveWorkerLaunchParams } = require('../lib/create/resolve-launch-params');
const mountMod = require('../lib/chrome-door/mount');
const probeMod = require('../lib/lane-probe/mount');
const { prepareWorkerCreation } = require('../lib/session-create/worker-creation-policy');
const { createWorkerAdmissionExit } = require('../lib/session-create/worker-admission-exit');
const probeTokens = require('../lib/lane-probe/tokens');
const { waitFor } = require('../../../tools/wait-for');
const { WORKER_DENIED_TOOLS } = require('../lib/session-create/worker-launch-sandbox');

const TOKEN_BYTES = 'ctmw_' + '7'.repeat(40);
// A mount descriptor exactly as the delegate path would build one: the shim path, the token FILE
// path, and the loopback CTM URL. NO token bytes anywhere in it.
const MOUNT = mountMod.buildChromeMount({
  repoRoot: '/opt/tools',
  tokenPath: '/var/lib/ctm-test/data/chrome-door/tokens/11111111-2222-3333-4444-555555555555',
  port: 3456,
  nodePath: '/usr/local/bin/node',
});

const CLAUDE_OPTS = {
  agent: 'claude', alias: 'anthropic-oauth', model: 'claude-sonnet-5', token: TOKEN_BYTES, proxyPort: 3459,
  briefPath: '/tmp/brief.md', cwd: '/tmp/proj', reportPath: '/tmp/report.md',
};
const CODEX_OPTS = {
  agent: 'codex', alias: 'route-x', model: 'gpt-5-codex', token: TOKEN_BYTES, proxyPort: 3459,
  briefPath: '/tmp/brief.md', cwd: '/tmp/proj', reportPath: '/tmp/worker-reports/abc-123.md',
};
const DSH_OPTS = {
  agent: 'dsh', alias: 'route-dsh', model: 'deepseek-v4p1-flash', token: TOKEN_BYTES, proxyPort: 3459,
  briefPath: '/tmp/brief.md', cwd: '/tmp/proj', reportPath: '/tmp/worker-reports/def-456.md',
};
const flagValue = (args, flag) => args[args.indexOf(flag) + 1];
// claudeMcpConfigArgs() emits the config as ONE `--mcp-config=<json>` token (the bare flag is
// variadic and would swallow a following positional prompt -- see lib/lifecycle-wake-experiment.js).
const MCP_CONFIG_PREFIX = '--mcp-config=';
const mcpConfigTokens = (args) => args.filter((a) => String(a).startsWith(MCP_CONFIG_PREFIX));
const mcpConfig = (args) => {
  assert.equal(args.includes('--mcp-config'), false, `a bare --mcp-config token must never appear: ${JSON.stringify(args)}`);
  const [token] = mcpConfigTokens(args);
  assert.ok(token, `argv must carry one --mcp-config=<json> token: ${JSON.stringify(args)}`);
  return JSON.parse(token.slice(MCP_CONFIG_PREFIX.length));
};
// Replays a codex argv's `-c mcp_servers.*` keys over the `mcp_servers={}` pin (honoring the pin's
// table-clearing effect) and returns the EFFECTIVE table the child would see.
function codexMcpTable(args) {
  const table = {};
  for (let i = 0; i < args.length - 1; i += 1) {
    if (args[i] !== '-c') continue;
    const expr = String(args[i + 1]);
    if (expr === 'mcp_servers={}') { for (const k of Object.keys(table)) delete table[k]; continue; }
    const m = /^mcp_servers\.([^.]+)\.(command|args)=(.*)$/.exec(expr);
    if (!m) continue;
    table[m[1]] = table[m[1]] || {};
    table[m[1]][m[2]] = JSON.parse(m[3]);
  }
  return table;
}

// ---------------------------------------------------------------------------------------------
// The default argv is unchanged
// ---------------------------------------------------------------------------------------------

test('claude — an absent mount and an explicit null produce the identical argv', () => {
  const absent = resolveWorkerLaunchParams({ ...CLAUDE_OPTS });
  const explicitNull = resolveWorkerLaunchParams({ ...CLAUDE_OPTS, chrome: null });
  assert.deepEqual(explicitNull.args, absent.args);
  assert.deepEqual(explicitNull.allowedTools, absent.allowedTools);
});

test('codex — an absent mount is byte-for-byte the same argv as an explicit null', () => {
  const absent = resolveWorkerLaunchParams({ ...CODEX_OPTS });
  const explicitNull = resolveWorkerLaunchParams({ ...CODEX_OPTS, chrome: null });
  assert.deepEqual(explicitNull.args, absent.args);
  assert.ok(!absent.args.some((a) => String(a).includes('ctm-chrome')), 'no ctm-chrome key by default');
});

test('dsh — an absent mount leaves the ACP mcpServers map empty', () => {
  const absent = resolveWorkerLaunchParams({ ...DSH_OPTS });
  assert.deepEqual(absent.acp.mcpServers, {});
  assert.deepEqual(resolveWorkerLaunchParams({ ...DSH_OPTS, chrome: null }).acp.mcpServers, {});
});

// ---------------------------------------------------------------------------------------------
// The mount appears, per harness
// ---------------------------------------------------------------------------------------------

test('claude — a browser worker carries the ctm-chrome stdio entry in --mcp-config and the tool in --allowedTools', () => {
  const launch = resolveWorkerLaunchParams({ ...CLAUDE_OPTS, chrome: MOUNT });
  const cfg = mcpConfig(launch.args);
  assert.deepEqual(cfg.mcpServers['ctm-chrome'], {
    type: 'stdio',
    command: '/usr/local/bin/node',
    args: MOUNT.args,
  });
  assert.equal(MOUNT.args[0], mountMod.shimPathFor('/opt/tools'));
  assert.deepEqual(MOUNT.args.slice(1), ['--token-file', MOUNT.tokenPath, '--ctm-url', 'http://127.0.0.1:3456']);
  assert.ok(launch.allowedTools.includes('mcp__ctm-chrome'), 'whole ctm-chrome server is allowed');
  assert.equal(flagValue(launch.args, '--allowedTools'), launch.allowedTools.join(' '));
  // Exactly one --strict-mcp-config / --mcp-config pair, as before.
  assert.equal(launch.args.filter((a) => a === '--strict-mcp-config').length, 1);
  assert.equal(launch.args.filter((a) => a === '--mcp-config').length, 0, 'the config is the inline single token now');
  assert.equal(mcpConfigTokens(launch.args).length, 1);
});

test('claude review profile — the door tool is added to the fixed review allow-list too', () => {
  const launch = resolveWorkerLaunchParams({ ...CLAUDE_OPTS, workerProfile: 'review', chrome: MOUNT, claudeVersion: '2.1.296' });
  assert.ok(launch.allowedTools.includes('mcp__ctm-chrome'));
  assert.ok(launch.allowedTools.includes('Read'));
  assert.deepEqual(mcpConfig(launch.args).mcpServers['ctm-chrome'].args[1], '--token-file');
});

test('codex — the ctm-chrome keys are emitted AFTER the mcp_servers={} empty-table pin', () => {
  const launch = resolveWorkerLaunchParams({ ...CODEX_OPTS, chrome: MOUNT });
  const pinAt = launch.args.indexOf('mcp_servers={}');
  assert.ok(pinAt >= 0, 'the empty-table pin is present');
  assert.equal(launch.args[pinAt - 1], '-c');
  const commandKey = launch.args.indexOf(`mcp_servers.ctm-chrome.command=${JSON.stringify('/usr/local/bin/node')}`);
  const argsKey = launch.args.indexOf(`mcp_servers.ctm-chrome.args=${JSON.stringify(MOUNT.args)}`);
  assert.ok(commandKey > pinAt, 'command key is after the pin');
  assert.ok(argsKey > commandKey, 'args key follows the command key');
  assert.equal(launch.args[commandKey - 1], '-c');
  assert.equal(launch.args[argsKey - 1], '-c');
});

test('dsh — the ACP mcpServers gains one ctm-chrome entry', () => {
  const launch = resolveWorkerLaunchParams({ ...DSH_OPTS, chrome: MOUNT });
  assert.deepEqual(launch.acp.mcpServers['ctm-chrome'], {
    name: 'ctm-chrome',
    command: '/usr/local/bin/node',
    args: MOUNT.args,
    env: [],
  });
});

test('dsh — a browser worker with named servers keeps both', () => {
  const launch = resolveWorkerLaunchParams({
    ...DSH_OPTS,
    mcpServers: { 'codebase-memory': { command: '/usr/local/bin/node', args: ['x.js'] } },
    chrome: MOUNT,
  });
  assert.deepEqual(Object.keys(launch.acp.mcpServers).sort(), ['codebase-memory', 'ctm-chrome']);
});

// ---------------------------------------------------------------------------------------------
// Codex effective mcp_servers is exactly { ctm-chrome }
// ---------------------------------------------------------------------------------------------

test('replaying the codex -c keys over `mcp_servers={}` yields exactly { ctm-chrome }', () => {
  const launch = resolveWorkerLaunchParams({ ...CODEX_OPTS, chrome: MOUNT });
  const table = codexMcpTable(launch.args);
  assert.deepEqual(Object.keys(table), ['ctm-chrome']);
  assert.deepEqual(table['ctm-chrome'], { command: '/usr/local/bin/node', args: MOUNT.args });
});

// ---------------------------------------------------------------------------------------------
// The deny list closes the unpoliced hub lane
// ---------------------------------------------------------------------------------------------

test('the worker deny list refuses hub_mcp_call / hub_mcp_list_tools', () => {
  assert.ok(WORKER_DENIED_TOOLS.includes('mcp__memda__hub_mcp_call'));
  assert.ok(WORKER_DENIED_TOOLS.includes('mcp__memda__hub_mcp_list_tools'));
});

// ---------------------------------------------------------------------------------------------
// No secret on argv
// ---------------------------------------------------------------------------------------------

test('every harness argv carries the token PATH and never the token bytes', () => {
  const launches = [
    resolveWorkerLaunchParams({ ...CLAUDE_OPTS, chrome: MOUNT }),
    resolveWorkerLaunchParams({ ...CODEX_OPTS, chrome: MOUNT }),
  ];
  for (const launch of launches) {
    const joined = [...(launch.args || [])].join('\u0000');
    assert.ok(joined.includes(MOUNT.tokenPath), 'the token file path is on argv');
    // The token VALUE (the worker proxy token) is a different secret; the door token file's bytes are
    // never on argv either — the descriptor holds only the path.
    assert.ok(!joined.includes(TOKEN_BYTES), 'no worker token bytes on argv');
  }
  // dsh has NO argv: the token path travels in the ACP entry's args (same rule, different carrier).
  const dsh = resolveWorkerLaunchParams({ ...DSH_OPTS, chrome: MOUNT });
  assert.deepEqual(dsh.args, []);
  const dshJoined = dsh.acp.mcpServers['ctm-chrome'].args.join('\u0000');
  assert.ok(dshJoined.includes(MOUNT.tokenPath));
  assert.ok(!dshJoined.includes(TOKEN_BYTES));
  assert.ok(!MOUNT.args.join('\u0000').includes(TOKEN_BYTES), 'no door token bytes in the mount spec');
});

// ---------------------------------------------------------------------------------------------
// The PROBE door's mount
// The mirror of the chrome cases above, one subsystem over: the same descriptor,
// the same per-harness carriers, the same token-path-never-bytes rule.
// ---------------------------------------------------------------------------------------------

const PROBE_MOUNT = probeMod.buildProbeMount({
  repoRoot: '/opt/tools',
  tokenPath: '/var/lib/ctm-test/data/lane-probe/tokens/11111111-2222-3333-4444-555555555555',
  port: 3456,
  nodePath: '/usr/local/bin/node',
});

test('claude — an absent probe mount and an explicit null produce the identical argv and tool list', () => {
  const absent = resolveWorkerLaunchParams({ ...CLAUDE_OPTS });
  const explicitNull = resolveWorkerLaunchParams({ ...CLAUDE_OPTS, probe: null });
  assert.deepEqual(explicitNull.args, absent.args);
  assert.deepEqual(explicitNull.allowedTools, absent.allowedTools);
  assert.ok(!absent.args.some((a) => String(a).includes('ctm-probe')), 'no ctm-probe token by default');
  assert.deepEqual(mcpConfig(absent.args), { mcpServers: {} });
});

test('codex — an absent probe mount is byte-for-byte the same argv as an explicit null', () => {
  const absent = resolveWorkerLaunchParams({ ...CODEX_OPTS });
  const explicitNull = resolveWorkerLaunchParams({ ...CODEX_OPTS, probe: null });
  assert.deepEqual(explicitNull.args, absent.args);
  assert.ok(!absent.args.some((a) => String(a).includes('ctm-probe')), 'no ctm-probe key by default');
});

test('dsh — an absent probe mount leaves the ACP mcpServers map unchanged', () => {
  const absent = resolveWorkerLaunchParams({ ...DSH_OPTS });
  assert.deepEqual(absent.acp.mcpServers, {});
  assert.deepEqual(resolveWorkerLaunchParams({ ...DSH_OPTS, probe: null }).acp.mcpServers, {});
});

test('claude — the ctm-probe stdio entry joins --mcp-config and mcp__ctm-probe joins --allowedTools', () => {
  const launch = resolveWorkerLaunchParams({ ...CLAUDE_OPTS, probe: PROBE_MOUNT });
  assert.deepEqual(mcpConfig(launch.args).mcpServers['ctm-probe'], {
    type: 'stdio',
    command: '/usr/local/bin/node',
    args: PROBE_MOUNT.args,
  });
  assert.equal(PROBE_MOUNT.args[0], probeMod.probeShimPathFor('/opt/tools'));
  // With the flag ON (the source default) the descriptor carries one trailing
  // `--related-sites`; without it the array is exactly `['--token-file', <file>, '--port', '3456']`.
  assert.deepEqual(PROBE_MOUNT.args.slice(1), ['--token-file', PROBE_MOUNT.tokenPath, '--port', '3456', probeMod.RELATED_SITES_ARG]);
  assert.ok(launch.allowedTools.includes('mcp__ctm-probe'), 'whole ctm-probe server is allowed');
  assert.equal(launch.allowedTools[launch.allowedTools.length - 1], 'mcp__ctm-probe', 'appended last, like the chrome tool');
  assert.equal(flagValue(launch.args, '--allowedTools'), launch.allowedTools.join(' '));
  assert.equal(mcpConfigTokens(launch.args).length, 1, 'still exactly one inline --mcp-config token');
  assert.equal(launch.args.filter((a) => a === '--strict-mcp-config').length, 1);
});

test('claude — both doors mounted keep one config token carrying both entries and both tools', () => {
  const launch = resolveWorkerLaunchParams({ ...CLAUDE_OPTS, chrome: MOUNT, probe: PROBE_MOUNT });
  assert.deepEqual(Object.keys(mcpConfig(launch.args).mcpServers).sort(), ['ctm-chrome', 'ctm-probe']);
  assert.ok(launch.allowedTools.includes('mcp__ctm-chrome'));
  assert.ok(launch.allowedTools.includes('mcp__ctm-probe'));
  assert.equal(mcpConfigTokens(launch.args).length, 1);
});

// buildProbeMount appends `--related-sites` when CTM_RELATED_SITES is on, and NOTHING else moves; off
// leaves the descriptor byte-for-byte the pre-change array. The flag is read at CALL time, so a fresh
// mount inside each test reflects the env this test set.

test('flag off — buildProbeMount is byte-for-byte the pre-change descriptor', () => {
  const previous = process.env.CTM_RELATED_SITES;
  process.env.CTM_RELATED_SITES = '0';
  try {
    const mount = probeMod.buildProbeMount({
      repoRoot: '/opt/tools',
      tokenPath: '/var/lib/ctm-test/data/lane-probe/tokens/11111111-2222-3333-4444-555555555555',
      port: 3456,
      nodePath: '/usr/local/bin/node',
    });
    assert.deepEqual(mount.args, [
      probeMod.probeShimPathFor('/opt/tools'),
      '--token-file',
      mount.tokenPath,
      '--port',
      '3456',
    ], 'flag off: no --related-sites, every other byte unchanged');
    assert.ok(!mount.args.includes(probeMod.RELATED_SITES_ARG));
  } finally {
    if (previous === undefined) delete process.env.CTM_RELATED_SITES;
    else process.env.CTM_RELATED_SITES = previous;
  }
});

test('flag on — args end with --related-sites and nothing else moves', () => {
  const previous = process.env.CTM_RELATED_SITES;
  delete process.env.CTM_RELATED_SITES;
  try {
    const mount = probeMod.buildProbeMount({
      repoRoot: '/opt/tools',
      tokenPath: '/var/lib/ctm-test/data/lane-probe/tokens/11111111-2222-3333-4444-555555555555',
      port: 3456,
      nodePath: '/usr/local/bin/node',
    });
    assert.equal(mount.args[mount.args.length - 1], probeMod.RELATED_SITES_ARG, 'the flag is the LAST argv element');
    assert.deepEqual(mount.args.slice(1, -1), ['--token-file', mount.tokenPath, '--port', '3456'], 'nothing else moved');
  } finally {
    if (previous === undefined) delete process.env.CTM_RELATED_SITES;
    else process.env.CTM_RELATED_SITES = previous;
  }
});

test('codex — the ctm-probe keys land after the mcp_servers={} pin and the effective table is exactly { ctm-probe }', () => {
  const launch = resolveWorkerLaunchParams({ ...CODEX_OPTS, probe: PROBE_MOUNT });
  const pinAt = launch.args.indexOf('mcp_servers={}');
  assert.ok(pinAt >= 0, 'the empty-table pin is present');
  const commandKey = launch.args.indexOf(`mcp_servers.ctm-probe.command=${JSON.stringify('/usr/local/bin/node')}`);
  const argsKey = launch.args.indexOf(`mcp_servers.ctm-probe.args=${JSON.stringify(PROBE_MOUNT.args)}`);
  assert.ok(commandKey > pinAt, 'command key is after the pin');
  assert.ok(argsKey > commandKey, 'args key follows the command key');
  assert.equal(launch.args[commandKey - 1], '-c');
  assert.equal(launch.args[argsKey - 1], '-c');
  const table = codexMcpTable(launch.args);
  assert.deepEqual(Object.keys(table), ['ctm-probe']);
  assert.deepEqual(table['ctm-probe'], { command: '/usr/local/bin/node', args: PROBE_MOUNT.args });
});

test('dsh — the ACP mcpServers gains one ctm-probe entry, beside a named server', () => {
  const launch = resolveWorkerLaunchParams({
    ...DSH_OPTS,
    mcpServers: { 'codebase-memory': { command: '/usr/local/bin/node', args: ['x.js'] } },
    probe: PROBE_MOUNT,
  });
  assert.deepEqual(launch.acp.mcpServers['ctm-probe'], {
    name: 'ctm-probe',
    command: '/usr/local/bin/node',
    args: PROBE_MOUNT.args,
    env: [],
  });
  assert.deepEqual(Object.keys(launch.acp.mcpServers).sort(), ['codebase-memory', 'ctm-probe']);
});

test('every harness carries the probe token PATH and never the probe token bytes', () => {
  const launches = [
    resolveWorkerLaunchParams({ ...CLAUDE_OPTS, probe: PROBE_MOUNT }),
    resolveWorkerLaunchParams({ ...CODEX_OPTS, probe: PROBE_MOUNT }),
  ];
  for (const launch of launches) {
    const joined = [...(launch.args || [])].join('\u0000');
    assert.ok(joined.includes(PROBE_MOUNT.tokenPath), 'the probe token file path is on argv');
    assert.ok(!joined.includes(TOKEN_BYTES), 'no worker proxy token bytes on argv');
  }
  const dsh = resolveWorkerLaunchParams({ ...DSH_OPTS, probe: PROBE_MOUNT });
  const dshJoined = dsh.acp.mcpServers['ctm-probe'].args.join('\u0000');
  assert.ok(dshJoined.includes(PROBE_MOUNT.tokenPath));
  assert.ok(!dshJoined.includes(TOKEN_BYTES));
  assert.equal(Object.prototype.hasOwnProperty.call(PROBE_MOUNT, 'token'), false, 'the mount descriptor holds only the path');
});

// ---------------------------------------------------------------------------------------------
// The probe capability FILE is revoked at the worker's end
// ---------------------------------------------------------------------------------------------

test('a worker exit removes its probe capability file (the one lib exit hook)', async () => {
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'ctm-probe-revoke-'));
  const sessionId = 'probe-close-1';
  // The process-wide store is pointed at a private mkdtemp for this test only; the exit hook reaches
  // it through `probeTokenStore()` with no deps, exactly as production does.
  probeTokens._resetProbeTokenStoreForTests();
  try {
    const store = probeTokens.probeTokenStore({ dir });
    const minted = await store.mint(sessionId);
    assert.equal(minted.file, path.join(dir, sessionId));
    assert.equal(fs.existsSync(minted.file), true, 'minted at launch');
    assert.equal(fs.statSync(minted.file).mode & 0o777, 0o600, 'the capability file is owner-only');
    const exit = createWorkerAdmissionExit({ admission: { onWorkerEnd: () => {} }, computeExitFailure: () => null, getSupervisor: () => null });
    exit.releaseAdmissionOnExit({ id: sessionId, agentRole: 'worker', _workerAlias: 'alias-1' }, 0);
    // The release is fire-and-forget by design (a teardown must never await it); waitFor — the repo's
    // own synchronization helper — is how this test observes it land.
    await waitFor(() => !fs.existsSync(minted.file), { label: 'probe token file released' });
    assert.equal(fs.existsSync(minted.file), false, 'the capability file is gone with the worker');
    assert.equal(await store.revoke(sessionId), false, 'nothing left to revoke');
  } finally {
    probeTokens._resetProbeTokenStoreForTests();
    await fs.promises.rm(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------------------------
// Item 1/4 — the policy seam: flag off records nothing; a mint failure never blocks
// ---------------------------------------------------------------------------------------------

const POLICY_CALLER = {};
const policyDeps = (probe) => ({ findProjectConfig: () => null, homedir: os.homedir, probe });
const preparePolicy = (deps, agent = 'claude') => prepareWorkerCreation({
  opts: { workerId: 'worker-probe-1' },
  cwd: '/tmp/proj',
  agent,
  deps,
  callerAuthority: POLICY_CALLER,
  warnIgnoredConcurrencyKey: () => {},
  DelegateError: class DelegateError extends Error {},
});

test('with CTM_PROBE_DOOR=0 a launch mounts nothing, records nothing and writes no token file', async () => {
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'ctm-probe-off-'));
  const previous = process.env.CTM_PROBE_DOOR;
  process.env.CTM_PROBE_DOOR = '0';
  probeTokens._resetProbeTokenStoreForTests();
  try {
    const store = probeTokens.probeTokenStore({ dir });
    const prepared = await preparePolicy(policyDeps({ mintProbeToken: store.mint }));
    assert.equal(prepared.probeMount, null, 'no mount');
    assert.equal(prepared.probeDoor, null, 'no launch-record fact at all');
    assert.deepEqual(await fs.promises.readdir(dir), [], 'the flag is read FIRST: nothing is minted');
  } finally {
    probeTokens._resetProbeTokenStoreForTests();
    if (previous === undefined) delete process.env.CTM_PROBE_DOOR; else process.env.CTM_PROBE_DOOR = previous;
    await fs.promises.rm(dir, { recursive: true, force: true });
  }
});

test('a mounted harness mints ONE token file and records { mounted: true }', async () => {
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'ctm-probe-mint-'));
  probeTokens._resetProbeTokenStoreForTests();
  try {
    const store = probeTokens.probeTokenStore({ dir });
    for (const agent of ['claude', 'codex', 'dsh']) {
      const prepared = await preparePolicy(policyDeps({ mintProbeToken: store.mint }), agent);
      assert.deepEqual(prepared.probeDoor, { mounted: true }, agent);
      assert.equal(prepared.probeMount.serverName, 'ctm-probe');
      assert.equal(prepared.probeMount.tokenPath, path.join(dir, 'worker-probe-1'));
      assert.equal(fs.statSync(prepared.probeMount.tokenPath).mode & 0o777, 0o600, agent);
    }
  } finally {
    probeTokens._resetProbeTokenStoreForTests();
    await fs.promises.rm(dir, { recursive: true, force: true });
  }
});

test('a harness that mounts no MCP servers records the reason and mints nothing', async () => {
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'ctm-probe-noharness-'));
  probeTokens._resetProbeTokenStoreForTests();
  try {
    const store = probeTokens.probeTokenStore({ dir });
    const prepared = await preparePolicy(policyDeps({ mintProbeToken: store.mint }), 'other-agent');
    assert.equal(prepared.probeMount, null);
    assert.deepEqual(prepared.probeDoor, { mounted: false, reason: 'harness_without_mcp' });
    assert.deepEqual(await fs.promises.readdir(dir), [], 'nothing minted for a harness that cannot carry the door');
  } finally {
    probeTokens._resetProbeTokenStoreForTests();
    await fs.promises.rm(dir, { recursive: true, force: true });
  }
});

test('item 1: a mint failure degrades to mint_failed and NEVER blocks the launch', async () => {
  const boom = async () => { throw new Error('disk on fire'); };
  const prepared = await preparePolicy(policyDeps({ mintProbeToken: boom }));
  assert.equal(prepared.probeMount, null);
  assert.deepEqual(prepared.probeDoor, { mounted: false, reason: 'mint_failed' });
});

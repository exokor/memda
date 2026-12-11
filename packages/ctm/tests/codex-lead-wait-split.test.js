'use strict';

// A Codex LEAD launch must keep ONLY the three long-blocking waits
// direct (`memda_worker_wait`, `memda_landing_wait`, `memda_session_ask_wait`) instead of putting
// all ~96 Memda tool schemas up front. The lead step therefore SPLITS the `memda` MCP server:
//   - `mcp_servers.memda.disabled_tools=[3 waits]`       -- hide the waits on the main entry
//   - a second `mcp_servers.memda-wait` entry (same transport, same `env_vars`) with
//     `enabled_tools=[3 waits]` + `enabled=true`
//   - `features.code_mode.direct_only_tool_namespaces=["mcp__memda_wait"]` -- the waits stay direct
// Every other Memda tool is then deferred under `mcp__memda`. `CTM_CODEX_LEAD_WAIT_SPLIT=0`
// restores today's whole-namespace pair byte-for-byte.
//
// Pure/hermetic: every fixture is a temp CODEX_HOME written in `before()`; no real ~/.codex is
// read, no CLI is spawned, no DB is opened, and nothing is written inside the repository.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const health = require('../lib/codex-launch-health');

const WAIT_TOOLS = ['memda_worker_wait', 'memda_landing_wait', 'memda_session_ask_wait'];
const WAIT_DIRECT_KEY = 'features.code_mode.direct_only_tool_namespaces=["mcp__memda_wait"]';
const WHOLE_NAMESPACE_KEY = 'features.code_mode.direct_only_tool_namespaces=["mcp__memda"]';
const DIRECT_ONLY_PREFIX = 'features.code_mode.direct_only_tool_namespaces=';
const DISABLED_PAIR = ['-c', `mcp_servers.memda.disabled_tools=${JSON.stringify(WAIT_TOOLS)}`];
// The cloned server's `-c` key prefix (`mcp_servers.<wait server>.`), spelled through the exported
// constant so the transport-key assertions never hard-code the server name.
const WAIT_KEY_PREFIX = `mcp_servers.${health.CODEX_LEAD_WAIT_SERVER}.`;

// Invented ids/paths only (never a real machine path).
const INVENTED_COMMAND = '/opt/ctm-invented/bin/memda-mcp-stdio.js';
const INVENTED_URL = 'http://127.0.0.1:4999/mcp';
const INVENTED_ENV_VARS = ['CTM_SESSION_ID', 'CODEX_THREAD_ID', 'MEMDA_API_TOKEN'];

/** Every direct-only `-c` value on an argv, in order. */
function directOnlyValues(args) {
  const values = [];
  for (let i = 0; i < args.length - 1; i += 1) {
    if (args[i] === '-c' && String(args[i + 1]).startsWith(DIRECT_ONLY_PREFIX)) values.push(args[i + 1]);
  }
  return values;
}

// The parsed `[mcp_servers.<name>]` entry, built through the module's OWN parser rather than a hand
// literal -- so the fixtures exercise parse -> build, and no bare project-name string appears in the
// source (tools/layout-literal-lint.js; the name lives only inside the TOML text below).
function memdaEntry(body) {
  return health.parseCodexMcpServers(`[mcp_servers."memda"]\n${body}\n`)[0];
}
/** The parsed `memda` entry a stdio config.toml declares. */
function stdioServer() {
  return memdaEntry(`command = "${INVENTED_COMMAND}"\nargs = ["--flag"]\nenv_vars = ["CTM_SESSION_ID", "CODEX_THREAD_ID", "MEMDA_API_TOKEN"]`);
}
function httpServer(extraBody = '') {
  return memdaEntry(`url = "${INVENTED_URL}"\n${extraBody}`);
}

let dir = null;
let homeCount = 0;
function writeCodexHome(configToml) {
  // A subdirectory of the one tmpdir-rooted fixture root (mkdir, never a second mkdtemp, so
  // tools/classify-test-tier.js keeps this file in the unit tier).
  const home = path.join(dir, `codex-home-${++homeCount}`);
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(path.join(home, 'config.toml'), configToml);
  return home;
}
const STDIO_CONFIG = `
[mcp_servers."memda"]
enabled = true
command = "${INVENTED_COMMAND}"
args = ["--flag"]
env_vars = ["CTM_SESSION_ID", "CODEX_THREAD_ID", "MEMDA_API_TOKEN"]
`;

test.before(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-codex-lead-wait-split-')); });
test.after(() => { if (dir) fs.rmSync(dir, { recursive: true, force: true }); });

/* ------------------------------------------------------------------ *
 * Stdio entry -> wait-split argv
 * ------------------------------------------------------------------ */

test('the applier emits the wait direct-only pair, the disabled_tools pair, then the memda-wait transport', () => {
  const report = health.applyCodexLeadDirectToolArgs(['resume', 'T1'], { mcpServers: [stdioServer()] });
  assert.equal(report.added, true);
  assert.equal(report.mode, 'wait-split');
  assert.deepEqual(report.args, [
    '-c', WAIT_DIRECT_KEY,
    ...DISABLED_PAIR,
    '-c', `mcp_servers.memda-wait.command=${JSON.stringify(INVENTED_COMMAND)}`,
    '-c', 'mcp_servers.memda-wait.args=["--flag"]',
    '-c', `mcp_servers.memda-wait.env_vars=${JSON.stringify(INVENTED_ENV_VARS)}`,
    '-c', `mcp_servers.memda-wait.enabled_tools=${JSON.stringify(WAIT_TOOLS)}`,
    '-c', 'mcp_servers.memda-wait.enabled=true',
    'resume', 'T1',
  ]);
  // The wait server's env_vars are byte-equal to the memda entry's (same per-process caller identity).
  assert.ok(report.args.includes(`mcp_servers.memda-wait.env_vars=${JSON.stringify(INVENTED_ENV_VARS)}`));
});

test('buildCodexLeadWaitSplitArgs emits exactly the split fragment (pure, no IO)', () => {
  const built = health.buildCodexLeadWaitSplitArgs(stdioServer());
  assert.deepEqual(built.args, [
    ...DISABLED_PAIR,
    '-c', `mcp_servers.memda-wait.command=${JSON.stringify(INVENTED_COMMAND)}`,
    '-c', 'mcp_servers.memda-wait.args=["--flag"]',
    '-c', `mcp_servers.memda-wait.env_vars=${JSON.stringify(INVENTED_ENV_VARS)}`,
    '-c', `mcp_servers.memda-wait.enabled_tools=${JSON.stringify(WAIT_TOOLS)}`,
    '-c', 'mcp_servers.memda-wait.enabled=true',
  ]);
});

test('end-to-end prepareCodexLaunch keeps the wait direct-only pair first and defers the rest', () => {
  const codexHome = writeCodexHome(STDIO_CONFIG);
  const report = health.prepareCodexLaunch({
    cmd: 'codex', args: ['resume', 'T1'], skipSkillRepair: true, codexHome,
    env: { CTM_CODEX_SKILL_REPAIR: '0', CTM_CODEX_HTTP_TRANSPORT: '0' },
  });
  assert.equal(report.leadDirectReport.mode, 'wait-split');
  // The direct-only pair stays argv[0..1]; the codex_tui exclusion rides right behind it, then the
  // split fragment (the applier prepends, then the TUI step inserts at index 2).
  assert.deepEqual(report.args.slice(0, 2), ['-c', WAIT_DIRECT_KEY]);
  assert.deepEqual(report.args.slice(2, 4), ['-c', 'features.code_mode.excluded_tool_namespaces=["mcp__codex_tui"]']);
  assert.deepEqual(report.args.slice(4, 6), DISABLED_PAIR);
  assert.deepEqual(report.args.slice(-2), ['resume', 'T1']);
  assert.equal(directOnlyValues(report.args).length, 1, 'exactly one direct-only pair');
  // Exactly one server is hidden and one is cloned; nothing else about the shape is duplicated.
  assert.equal(report.args.filter((a, i) => a === '-c' && String(report.args[i + 1]).startsWith('mcp_servers.memda.')).length, 1);
  assert.equal(report.args.filter((a, i) => a === '-c' && String(report.args[i + 1]).startsWith('mcp_servers.memda-wait.')).length, 5);
});

/* ------------------------------------------------------------------ *
 * Http entry -> url transport, no command/args
 * ------------------------------------------------------------------ */

test('an http memda entry clones url (+bearer_token_env_var when present), never command/args', () => {
  const built = health.buildCodexLeadWaitSplitArgs(httpServer('bearer_token_env_var = "MEMDA_API_TOKEN"'));
  assert.deepEqual(built.args, [
    ...DISABLED_PAIR,
    '-c', `mcp_servers.memda-wait.url=${JSON.stringify(INVENTED_URL)}`,
    '-c', `mcp_servers.memda-wait.bearer_token_env_var=${JSON.stringify('MEMDA_API_TOKEN')}`,
    '-c', `mcp_servers.memda-wait.enabled_tools=${JSON.stringify(WAIT_TOOLS)}`,
    '-c', 'mcp_servers.memda-wait.enabled=true',
  ]);
  // No command/args/env_vars pair at all on an http entry.
  const transportKeys = built.args.filter((arg) => String(arg).startsWith(WAIT_KEY_PREFIX));
  assert.equal(transportKeys.some((arg) => /^(command|args|env_vars)=/.test(arg.slice(WAIT_KEY_PREFIX.length))), false);

  // No bearer_token_env_var -> the key is simply absent (never emitted empty).
  const bare = health.buildCodexLeadWaitSplitArgs(httpServer());
  assert.equal(bare.args.some((arg) => arg.includes('bearer_token_env_var')), false);
  assert.ok(bare.args.includes(`mcp_servers.memda-wait.url=${JSON.stringify(INVENTED_URL)}`));
});

/* ------------------------------------------------------------------ *
 * Worker launch -> untouched argv
 * ------------------------------------------------------------------ */

test('a worker launch (model_provider override pre-plan) gains nothing at all', () => {
  const workerArgs = ['-c', 'model_provider="ctm-worker"', '-c', 'model_providers.ctm-worker.name="x"', 'resume', 'T1'];
  const report = health.applyCodexLeadDirectToolArgs(workerArgs, { mcpServers: [stdioServer()] });
  assert.equal(report.added, false);
  assert.equal(report.skipped, 'worker_provider_override');
  assert.deepEqual(report.args, workerArgs);

  // The end-to-end path also leaves a worker's provider-override argv with no direct-only pair.
  const codexHome = writeCodexHome(STDIO_CONFIG);
  const planned = health.prepareCodexLaunch({
    cmd: 'codex', args: workerArgs.slice(), skipSkillRepair: true, codexHome,
    env: { CTM_CODEX_SKILL_REPAIR: '0', CTM_CODEX_HTTP_TRANSPORT: '0' },
  });
  assert.equal(planned.leadDirectReport.skipped, 'worker_provider_override');
  assert.equal(directOnlyValues(planned.args).length, 0);
});

/* ------------------------------------------------------------------ *
 * The flag off / skips -> today's whole-namespace argv
 * ------------------------------------------------------------------ */

test('CTM_CODEX_LEAD_WAIT_SPLIT=0 (options.env) restores the exact whole-namespace argv', () => {
  const report = health.applyCodexLeadDirectToolArgs(['resume', 'T1'], {
    env: { CTM_CODEX_LEAD_WAIT_SPLIT: '0' }, mcpServers: [stdioServer()],
  });
  assert.equal(report.mode, 'whole-namespace');
  assert.equal(report.skipped, 'flag_off');
  assert.deepEqual(report.args, ['-c', WHOLE_NAMESPACE_KEY, 'resume', 'T1']);

  // The same through the process env (set/restored inside the test), over a real config.toml.
  const codexHome = writeCodexHome(STDIO_CONFIG);
  const previous = process.env.CTM_CODEX_LEAD_WAIT_SPLIT;
  process.env.CTM_CODEX_LEAD_WAIT_SPLIT = '0';
  try {
    const planned = health.prepareCodexLaunch({
      cmd: 'codex', args: ['resume', 'T1'], skipSkillRepair: true, codexHome,
      env: { CTM_CODEX_SKILL_REPAIR: '0', CTM_CODEX_HTTP_TRANSPORT: '0' },
    });
    assert.equal(planned.leadDirectReport.mode, 'whole-namespace');
    assert.equal(planned.leadDirectReport.skipped, 'flag_off');
    assert.deepEqual(planned.args.slice(0, 2), ['-c', WHOLE_NAMESPACE_KEY]);
    assert.equal(planned.args.some((a) => String(a).includes('memda-wait')), false, 'no split pairs at all');
  } finally {
    if (previous === undefined) delete process.env.CTM_CODEX_LEAD_WAIT_SPLIT;
    else process.env.CTM_CODEX_LEAD_WAIT_SPLIT = previous;
  }
});

test('a missing / disabled / already-filtered memda entry falls back with the skip reason', () => {
  const missing = health.buildCodexLeadWaitSplitArgs(undefined);
  assert.deepEqual(missing, { skipped: 'no_memda_server' });
  const disabled = health.buildCodexLeadWaitSplitArgs(memdaEntry('enabled = false\ncommand = "node"'));
  assert.deepEqual(disabled, { skipped: 'server_disabled' });
  const transportless = health.buildCodexLeadWaitSplitArgs(memdaEntry('enabled = true'));
  assert.deepEqual(transportless, { skipped: 'no_transport' });
  const filtered = health.buildCodexLeadWaitSplitArgs(memdaEntry('command = "node"\nenabled_tools = ["x"]'));
  assert.deepEqual(filtered, { skipped: 'already_filtered' });
  const filteredDisabled = health.buildCodexLeadWaitSplitArgs(memdaEntry('command = "node"\ndisabled_tools = ["x"]'));
  assert.deepEqual(filteredDisabled, { skipped: 'already_filtered' });

  // Each skip makes the applier fall back to the whole-namespace pair and REPORT why.
  const cases = [
    [{ mcpServers: [] }, 'no_memda_server'],
    [{ mcpServers: [memdaEntry('enabled = false\ncommand = "node"')] }, 'server_disabled'],
    [{ mcpServers: [memdaEntry('enabled = true')] }, 'no_transport'],
    [{ mcpServers: [memdaEntry('command = "node"\nenabled_tools = ["x"]')] }, 'already_filtered'],
  ];
  for (const [options, reason] of cases) {
    const report = health.applyCodexLeadDirectToolArgs(['resume', 'T1'], options);
    assert.equal(report.mode, 'whole-namespace', reason);
    assert.equal(report.skipped, reason);
    assert.deepEqual(report.args, ['-c', WHOLE_NAMESPACE_KEY, 'resume', 'T1']);
  }
});

/* ------------------------------------------------------------------ *
 * Idempotent
 * ------------------------------------------------------------------ */

test('applying twice never doubles any pair; a pre-existing direct-only pair is respected', () => {
  const once = health.applyCodexLeadDirectToolArgs(['resume', 'T1'], { mcpServers: [stdioServer()] });
  const twice = health.applyCodexLeadDirectToolArgs(once.args, { mcpServers: [stdioServer()] });
  assert.equal(twice.added, false);
  assert.equal(twice.skipped, 'already_configured');
  assert.deepEqual(twice.args, once.args);
  assert.equal(directOnlyValues(twice.args).length, 1);
  assert.equal(twice.args.filter((a) => String(a).includes('mcp_servers.memda-wait.command=')).length, 1);

  // A pre-existing whole-namespace pair (a caller's own argv) is left exactly as-is.
  const preexisting = health.applyCodexLeadDirectToolArgs(['-c', WHOLE_NAMESPACE_KEY, 'resume', 'T1'], { mcpServers: [stdioServer()] });
  assert.equal(preexisting.skipped, 'already_configured');
  assert.deepEqual(preexisting.args, ['-c', WHOLE_NAMESPACE_KEY, 'resume', 'T1']);
});

/* ------------------------------------------------------------------ *
 * Constants
 * ------------------------------------------------------------------ */

test('the frozen wait-split constants are exported and immutable', () => {
  assert.deepEqual([...health.CODEX_LEAD_WAIT_TOOLS], WAIT_TOOLS);
  assert.equal(health.CODEX_LEAD_WAIT_SERVER, 'memda-wait');
  assert.equal(health.CODEX_LEAD_WAIT_NAMESPACE, 'mcp__memda_wait');
  assert.equal(health.CODEX_LEAD_WAIT_SPLIT_FLAG, 'CTM_CODEX_LEAD_WAIT_SPLIT');
  assert.deepEqual([...health.CODEX_LEAD_WAIT_DIRECT_ARGS], ['-c', WAIT_DIRECT_KEY]);
  assert.equal(Object.isFrozen(health.CODEX_LEAD_WAIT_TOOLS), true);
  assert.equal(Object.isFrozen(health.CODEX_LEAD_WAIT_DIRECT_ARGS), true);
  // The whole-namespace pair survives as the documented FALLBACK.
  assert.deepEqual([...health.CODEX_LEAD_DIRECT_TOOL_ARGS], ['-c', WHOLE_NAMESPACE_KEY]);
  assert.equal(health._internals.buildCodexLeadWaitSplitArgs, health.buildCodexLeadWaitSplitArgs);
});

test('parseCodexMcpServers captures env_vars / enabled_tools / disabled_tools without disturbing the rest', () => {
  const servers = health.parseCodexMcpServers(`
[mcp_servers."memda"]
command = "node"
args = ["a.js"]
env_vars = ["CTM_SESSION_ID", "MEMDA_API_TOKEN"]
enabled_tools = ["memda_worker_wait"]
`);
  assert.equal(servers.length, 1);
  const [server] = servers;
  assert.deepEqual(server.envVars, ['CTM_SESSION_ID', 'MEMDA_API_TOKEN']);
  assert.deepEqual(server.enabledTools, ['memda_worker_wait']);
  assert.deepEqual(server.args, ['a.js']);
  assert.equal(server.command, 'node');
  assert.equal(server.transport, 'stdio');
});

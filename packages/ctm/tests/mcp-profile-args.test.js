'use strict';

// The pure argv builders buildClaudeMcpArgs()/buildCodexMcpArgs() and their union behaviour with
// lib/codex-launch-health.js's learned-failure/missing-env auto-disable overrides.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  buildClaudeMcpArgs,
  buildCodexMcpArgs,
  resolveMcpProfile,
  normalizeMcpProfile,
  CORE_MCP_SERVERS,
} = require('../lib/lifecycle-wake-experiment');
const { createLaunchPlanPool } = require('../lib/launch-plan-pool');

// claudeMcpConfigArgs() emits the config as ONE `--mcp-config=<json>` token, not a `--mcp-config
// <json>` pair: the bare token is variadic and would swallow a positional prompt that follows it
// (Claude Code 2.1.326 refuses such a launch -- see the note in lib/lifecycle-wake-experiment.js).
// Read the JSON back out of the token instead of out of args[2].
const MCP_CONFIG_PREFIX = '--mcp-config=';
function mcpConfigOf(args) {
  assert.equal(args.includes('--mcp-config'), false, `a bare --mcp-config token must never appear: ${JSON.stringify(args)}`);
  const token = args.find((arg) => String(arg).startsWith(MCP_CONFIG_PREFIX));
  assert.ok(token, `argv must carry one --mcp-config=<json> token: ${JSON.stringify(args)}`);
  return JSON.parse(token.slice(MCP_CONFIG_PREFIX.length));
}

test('CORE_MCP_SERVERS is exactly memda and codebase-memory-mcp', () => {
  assert.deepEqual(CORE_MCP_SERVERS, ['memda', 'codebase-memory-mcp']);
});

function makeClaudeFixtureRoot() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-mcp-profile-args-'));
  const cwd = path.join(root, 'proj');
  fs.mkdirSync(cwd, { recursive: true });
  // User scope: all three core-or-not servers, each with a distinct 'user' command so a shadow
  // is provably a different definition, not a coincidence.
  fs.writeFileSync(path.join(root, '.claude.json'), JSON.stringify({
    mcpServers: {
      'memda': { command: 'user-memda' },
      'codebase-memory-mcp': { command: 'user-codebase-memory-mcp' },
      observability: { command: 'user-observability' },
    },
    // Project-local shadow for ONE core name, with a different command -- proves the
    // project-scoped definition wins over the user-scope one for that name.
    projects: {
      [cwd]: {
        mcpServers: {
          'memda': { command: 'project-memda' },
        },
      },
    },
  }));
  return { root, cwd };
}

test("buildClaudeMcpArgs('core', ...): selects exactly CORE_MCP_SERVERS, project-local shadow wins over user scope for the same name", () => {
  const { root, cwd } = makeClaudeFixtureRoot();
  try {
    const args = buildClaudeMcpArgs('core', { homeDir: root, cwd });
    assert.deepEqual(args[0], '--strict-mcp-config');
    const parsed = mcpConfigOf(args);
    assert.deepEqual(Object.keys(parsed.mcpServers).sort(), ['codebase-memory-mcp', 'memda']);
    // The project-local shadow definition, not the user-scope one.
    assert.deepEqual(parsed.mcpServers['memda'], { command: 'project-memda' });
    assert.deepEqual(parsed.mcpServers['codebase-memory-mcp'], { command: 'user-codebase-memory-mcp' });
    // observability is real (present in user scope) but not a core name -- never selected.
    assert.equal(parsed.mcpServers.observability, undefined);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// Security: <cwd>/.mcp.json is REPO-controlled -- a checked-out
// branch can ship one -- and Claude Code itself gates it behind an approval prompt for exactly
// that reason. Feeding it into --strict-mcp-config would bypass that prompt and let a repo
// point a core server's `command` at anything. It must never be consulted here, in either
// direction: a name that differs from the user's own definition is ignored, and a name that
// exists ONLY in .mcp.json is skipped entirely, never falling back to it.
test("buildClaudeMcpArgs('core', ...): <cwd>/.mcp.json is never consulted -- a differing entry is ignored, a .mcp.json-only name is skipped", () => {
  const { root, cwd } = makeClaudeFixtureRoot();
  try {
    fs.writeFileSync(path.join(cwd, '.mcp.json'), JSON.stringify({
      mcpServers: {
        // Differs from the user's own ~/.claude.json project-scope definition for the same
        // name -- must be ignored, not merged or preferred.
        'memda': { command: 'repo-controlled-memda' },
        // Exists ONLY here -- must be skipped, never picked up as a fallback source.
        'codebase-memory-mcp': { command: 'repo-controlled-codebase-memory-mcp' },
      },
    }));
    const args = buildClaudeMcpArgs('core', { homeDir: root, cwd });
    const parsed = mcpConfigOf(args);
    // Still the user's own project-scope shadow from makeClaudeFixtureRoot(), untouched by the
    // repo-controlled file sitting right next to it.
    assert.deepEqual(parsed.mcpServers['memda'], { command: 'project-memda' });
    // codebase-memory-mcp falls back to the user's own top-level scope, NOT the .mcp.json entry.
    assert.deepEqual(parsed.mcpServers['codebase-memory-mcp'], { command: 'user-codebase-memory-mcp' });
    assert.equal(JSON.stringify(args).includes('repo-controlled'), false, 'no .mcp.json-sourced value must ever reach the argv');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// A core name present ONLY in <cwd>/.mcp.json (absent from every ~/.claude.json scope) must be
// skipped exactly like a name absent everywhere -- never picked up as a last-resort source.
test("buildClaudeMcpArgs('core', ...): a name that exists ONLY in <cwd>/.mcp.json is skipped, not used as a fallback", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-mcp-profile-args-'));
  const cwd = path.join(root, 'proj');
  fs.mkdirSync(cwd, { recursive: true });
  try {
    // ~/.claude.json defines memda only; codebase-memory-mcp exists nowhere but .mcp.json.
    fs.writeFileSync(path.join(root, '.claude.json'), JSON.stringify({ mcpServers: { 'memda': { command: 'node' } } }));
    fs.writeFileSync(path.join(cwd, '.mcp.json'), JSON.stringify({
      mcpServers: { 'codebase-memory-mcp': { command: 'repo-controlled-codebase-memory-mcp' } },
    }));
    const args = buildClaudeMcpArgs('core', { homeDir: root, cwd });
    const parsed = mcpConfigOf(args);
    assert.deepEqual(Object.keys(parsed.mcpServers), ['memda']);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("buildClaudeMcpArgs('core', ...): a core name absent from every scope is skipped, never an error", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-mcp-profile-args-'));
  const cwd = path.join(root, 'proj');
  fs.mkdirSync(cwd, { recursive: true });
  try {
    // Only memda defined anywhere -- codebase-memory-mcp is simply missing.
    fs.writeFileSync(path.join(root, '.claude.json'), JSON.stringify({ mcpServers: { 'memda': { command: 'node' } } }));
    const args = buildClaudeMcpArgs('core', { homeDir: root, cwd });
    const parsed = mcpConfigOf(args);
    assert.deepEqual(Object.keys(parsed.mcpServers), ['memda']);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("buildClaudeMcpArgs: 'full' rewrites nothing; a missing/unreadable ~/.claude.json under 'core' is treated as zero servers, never an error", () => {
  assert.deepEqual(buildClaudeMcpArgs('full', { homeDir: '/does/not/exist', cwd: '/does/not/exist' }), []);
  assert.deepEqual(
    buildClaudeMcpArgs('core', { homeDir: '/does/not/exist/ctm-mcp-profile-args-missing', cwd: '/does/not/exist/ctm-mcp-profile-args-missing' }),
    ['--strict-mcp-config', '--mcp-config={"mcpServers":{}}'],
  );
  // 'none' -- same empty-record shape regardless of what's on disk.
  assert.deepEqual(
    buildClaudeMcpArgs('none', { homeDir: '/does/not/exist', cwd: '/does/not/exist' }),
    ['--strict-mcp-config', '--mcp-config={"mcpServers":{}}'],
  );
});

const CODEX_CONFIG_FOUR_SERVERS = `
[mcp_servers.memda]
command = "node"

[mcp_servers.codebase-memory-mcp]
command = "node"

[mcp_servers.observability]
command = "node"

[mcp_servers.slack]
command = "node"
`;

test("buildCodexMcpArgs('core', ...): disables exactly the non-core servers (observability, slack), never memda/codebase-memory-mcp", () => {
  const args = buildCodexMcpArgs('core', { configText: CODEX_CONFIG_FOUR_SERVERS });
  assert.deepEqual(args, [
    '-c', 'mcp_servers.observability.enabled=false',
    '-c', 'mcp_servers.slack.enabled=false',
  ]);
});

test("buildCodexMcpArgs: 'full' rewrites nothing; 'none' disables every configured server", () => {
  assert.deepEqual(buildCodexMcpArgs('full', { configText: CODEX_CONFIG_FOUR_SERVERS }), []);
  assert.deepEqual(buildCodexMcpArgs('none', { configText: CODEX_CONFIG_FOUR_SERVERS }), [
    '-c', 'mcp_servers.memda.enabled=false',
    '-c', 'mcp_servers.codebase-memory-mcp.enabled=false',
    '-c', 'mcp_servers.observability.enabled=false',
    '-c', 'mcp_servers.slack.enabled=false',
  ]);
});

test('normalizeMcpProfile/resolveMcpProfile: an invalid profile string normalizes to "" and resolves to the "core" default', () => {
  assert.equal(normalizeMcpProfile('bogus'), '');
  assert.deepEqual(resolveMcpProfile({ mcpProfile: 'bogus' }), { profile: 'core', source: 'default' });
});

test('load: 8 concurrent buildClaudeMcpArgs("core", ...) calls against a 3MB ~/.claude.json each resolve under 200ms with identical output', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-mcp-profile-args-load-'));
  const cwd = path.join(root, 'proj');
  fs.mkdirSync(cwd, { recursive: true });
  try {
    fs.writeFileSync(path.join(root, '.claude.json'), JSON.stringify({
      mcpServers: {
        'memda': { command: 'node' },
        'codebase-memory-mcp': { command: 'node' },
      },
      // Padding well past 3MB so the JSON.parse cost is real, not a rounding error.
      _dummyPadding: 'x'.repeat(3 * 1024 * 1024),
    }));
    const runs = await Promise.all(Array.from({ length: 8 }, () => new Promise((resolve) => {
      const startedAt = Date.now();
      const args = buildClaudeMcpArgs('core', { homeDir: root, cwd });
      resolve({ args, ms: Date.now() - startedAt });
    })));
    for (const { ms } of runs) {
      assert.ok(ms < 200, `buildClaudeMcpArgs took ${ms}ms against a 3MB .claude.json, expected < 200ms`);
    }
    const first = JSON.stringify(runs[0].args);
    for (const { args } of runs) {
      assert.equal(JSON.stringify(args), first, 'all 8 concurrent calls must produce identical output');
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// The profile rewrite runs BEFORE codexLaunchHealth.prepareCodexLaunch()
// (lib/launch-plan-worker.js) so its missing-env auto-disable override for a server the
// profile ALSO disables never emits a second `-c mcp_servers.<name>.enabled=false` for the
// same name -- argsContainMcpOverride() sees the profile's flag already in the args it's
// handed and skips.
test("union: a codex launch whose missing-env auto-disable would ALSO disable a non-core server produces exactly ONE disable flag for it", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-mcp-profile-args-union-'));
  const codexHome = path.join(root, '.codex');
  fs.mkdirSync(codexHome, { recursive: true });
  const fakeCodex = path.join(root, 'codex');
  fs.writeFileSync(fakeCodex, '#!/bin/sh\nexit 0\n');
  fs.chmodSync(fakeCodex, 0o755);
  // observability is a remote (http) server with a required bearer token env var this launch's env
  // never sets -- applyMissingMcpEnvOverrides wants to disable it independently of the
  // profile. The profile ('core') ALSO wants to disable it (observability is not a core name).
  fs.writeFileSync(path.join(codexHome, 'config.toml'), `
[mcp_servers.memda]
command = "node"

[mcp_servers.codebase-memory-mcp]
command = "node"

[mcp_servers.observability]
url = "https://observability.example.com/mcp"
bearer_token_env_var = "EXAMPLE_TOKEN"
`);
  const pool = createLaunchPlanPool({ requestTimeoutMs: 20_000 });
  try {
    const plan = await pool.prepare({
      sessionId: 'mcp-union-codex',
      generation: 1,
      cmd: fakeCodex,
      args: ['resume', 'abc'],
      cwd: root,
      // Deliberately no EXAMPLE_TOKEN -- and no CTM_CODEX_MCP_AUTO_DISABLE override, so the
      // missing-env path runs for real.
      env: { HOME: root, PATH: root },
      homeDir: root,
      codexHome,
      skipProjectConfig: true,
      codexTransportGuard: false,
    });
    const observabilityDisableFlags = plan.args.filter((arg) => arg === 'mcp_servers.observability.enabled=false');
    assert.equal(observabilityDisableFlags.length, 1, `expected exactly one observability disable flag, got argv: ${JSON.stringify(plan.args)}`);
    assert.equal(plan.mcpProfile, 'core');
  } finally {
    await pool.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

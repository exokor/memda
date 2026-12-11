'use strict';

// The Codex desktop app periodically rewrites ~/.codex/config.toml with app-only MCP servers
// that declare NO transport (no `command`, no `url`) — e.g. [mcp_servers.codex_apps] holding only
// startup_timeout_sec. The standalone `codex` CLI that CTM spawns to resume a session rejects those
// outright ("invalid transport in `mcp_servers.codex_apps`") and dies before the session loads.
// This guard scans the config text, finds transport-less servers, and builds `-c` overrides that
// hand each one an inert, DISABLED stdio transport (enabled=false ⇒ never spawned) so the CLI loads.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const guard = require('../lib/codex-config-guard');

const REAL_SHAPE = `
model = "gpt-5.5"

[projects."/Users/example/ws/project"]
trust_level = "trusted"

[mcp_servers.slack]
url = "https://mcp.slack.com/mcp"
bearer_token_env_var = "SLACK_MCP_TOKEN"

[mcp_servers.sendgrid]
command = "npx"
args = ["sendgrid-mcp"]
enabled = false

[mcp_servers.sendgrid.env]
SENDGRID_API_KEY = "secret"

[mcp_servers."example-search_default"]
url = "https://example.com/mcp"

[mcp_servers.node_repl]
args = []
command = "/Applications/Codex.app/Contents/Resources/cua_node/bin/node_repl"
startup_timeout_sec = 120

[mcp_servers.node_repl.env]
CODEX_HOME = "/Users/example/.codex"

[mcp_servers.codex_apps]
startup_timeout_sec = 120

[mcp_servers.example-tool]
startup_timeout_sec = 120

[marketplaces.openai-bundled]
source_type = "local"
`;

test('findTransportlessMcpServers flags ONLY servers lacking command and url', () => {
  const names = guard.findTransportlessMcpServers(REAL_SHAPE);
  assert.deepEqual(names, ['codex_apps', 'example-tool']);
});

test('a server with command (even with sub-tables after it) is NOT flagged', () => {
  // node_repl declares a command then a [mcp_servers.node_repl.env] sub-table — must stay healthy.
  const names = guard.findTransportlessMcpServers(REAL_SHAPE);
  assert.ok(!names.includes('node_repl'));
  assert.ok(!names.includes('sendgrid')); // command present, sub-table .env after
  assert.ok(!names.includes('slack'));    // url present
});

test('non-mcp tables (projects, marketplaces) and top-level keys are ignored', () => {
  const names = guard.findTransportlessMcpServers(REAL_SHAPE);
  assert.ok(!names.includes('"/Users/example/ws/project"'));
  assert.ok(!names.includes('openai-bundled'));
});

test('a quoted-name transport-less server is detected and unquoted', () => {
  const cfg = `
[mcp_servers."weird-name"]
startup_timeout_sec = 120
`;
  assert.deepEqual(guard.findTransportlessMcpServers(cfg), ['weird-name']);
});

test('empty / missing config yields no servers', () => {
  assert.deepEqual(guard.findTransportlessMcpServers(''), []);
  assert.deepEqual(guard.findTransportlessMcpServers(null), []);
});

test('buildCodexTransportOverrideArgs emits an inert, disabled stdio transport per server', () => {
  const args = guard.buildCodexTransportOverrideArgs(['codex_apps', 'example-tool']);
  assert.deepEqual(args, [
    '-c', 'mcp_servers.codex_apps.command="/usr/bin/true"',
    '-c', 'mcp_servers.codex_apps.enabled=false',
    '-c', 'mcp_servers.example-tool.command="/usr/bin/true"',
    '-c', 'mcp_servers.example-tool.enabled=false',
  ]);
});

test('buildCodexTransportOverrideArgs quotes non-bareword server names in the -c key path', () => {
  const args = guard.buildCodexTransportOverrideArgs(['has.dot']);
  assert.deepEqual(args, [
    '-c', 'mcp_servers."has.dot".command="/usr/bin/true"',
    '-c', 'mcp_servers."has.dot".enabled=false',
  ]);
});

test('codexMcpTransportGuardArgs reads a real config file and returns the override args', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-codexguard-'));
  try {
    fs.writeFileSync(path.join(dir, 'config.toml'), REAL_SHAPE);
    const args = guard.codexMcpTransportGuardArgs(dir);
    assert.deepEqual(args, [
      '-c', 'mcp_servers.codex_apps.command="/usr/bin/true"',
      '-c', 'mcp_servers.codex_apps.enabled=false',
      '-c', 'mcp_servers.example-tool.command="/usr/bin/true"',
      '-c', 'mcp_servers.example-tool.enabled=false',
    ]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('codexMcpTransportGuardArgs is best-effort: missing file → [] (never throws)', () => {
  assert.deepEqual(guard.codexMcpTransportGuardArgs('/no/such/codex/home'), []);
});

test('codexMcpTransportGuardArgs returns [] for a healthy config (no transport-less servers)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-codexguard-ok-'));
  try {
    fs.writeFileSync(path.join(dir, 'config.toml'),
      '[mcp_servers.slack]\nurl = "https://mcp.slack.com/mcp"\n');
    assert.deepEqual(guard.codexMcpTransportGuardArgs(dir), []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

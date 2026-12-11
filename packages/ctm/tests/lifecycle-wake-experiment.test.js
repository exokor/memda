'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  applyMcpFreeWakeArm,
  codexMcpDisableArgs,
  CLAUDE_EMPTY_MCP_CONFIG,
  resolveCoreClaudeMcpServers,
  CORE_MCP_SERVERS,
} = require('../lib/lifecycle-wake-experiment');

test('Claude MCP-free wake arm is strict and replaces ambient MCP configuration per launch', () => {
  assert.deepEqual(
    applyMcpFreeWakeArm({ provider: 'claude', args: ['--resume', 'abc'] }),
    ['--strict-mcp-config', '--mcp-config={"mcpServers":{}}', '--resume', 'abc'],
  );
  // The config is a SINGLE token. `--mcp-config` is variadic: the two-token spelling keeps
  // consuming following non-option tokens, so a positional prompt right after it was swallowed as
  // a second config value and Claude Code 2.1.326 refused the launch ("... was read as a value of
  // --mcp-config, not as a prompt"). Inline `--opt=value` closes the continuation.
  assert.equal(applyMcpFreeWakeArm({ provider: 'claude', args: [] }).includes('--mcp-config'), false,
    'the bare --mcp-config token must never appear: it re-opens the variadic swallow');
});

// Regression pin. The payload used to be a bare `{}`, which Claude Code v2.1.229
// rejects outright ("Invalid MCP configuration: mcpServers: Invalid input: expected record,
// received undefined") and exits 1 on — so the arm did not produce an MCP-free session, it
// produced no session at all. That went unnoticed because the arm was dev-instance-gated and
// asserted only against itself. The literal is spelled out here, NOT built from
// CLAUDE_EMPTY_MCP_CONFIG, so a future edit to that constant has to face this test.
test('the claude --mcp-config payload is a config OBJECT with an empty mcpServers record, never a bare {}', () => {
  assert.equal(CLAUDE_EMPTY_MCP_CONFIG, '{"mcpServers":{}}');
  const parsed = JSON.parse(CLAUDE_EMPTY_MCP_CONFIG);
  assert.deepEqual(parsed, { mcpServers: {} });
  assert.notEqual(CLAUDE_EMPTY_MCP_CONFIG, '{}', 'a bare {} makes the claude CLI exit 1 before it draws anything');
});

test('Codex MCP-free wake arm disables every configured server with TOML-safe keys', () => {
  const configText = `
[mcp_servers.memda]
command = "node"

[mcp_servers."codebase memory"]
url = "http://localhost:3000"
`;
  assert.deepEqual(codexMcpDisableArgs(configText), [
    '-c', 'mcp_servers.memda.enabled=false',
    '-c', 'mcp_servers."codebase memory".enabled=false',
  ]);
  assert.deepEqual(
    applyMcpFreeWakeArm({ provider: 'codex', args: ['resume', 'abc'], codexConfigText: configText }),
    [
      '-c', 'mcp_servers.memda.enabled=false',
      '-c', 'mcp_servers."codebase memory".enabled=false',
      'resume', 'abc',
    ],
  );
});

test('normal wake arm preserves provider launch arguments byte-for-byte', () => {
  const args = ['resume', 'abc'];
  assert.deepEqual(applyMcpFreeWakeArm({ provider: 'codex', args, arm: 'normal' }), args);
  assert.notStrictEqual(applyMcpFreeWakeArm({ provider: 'codex', args, arm: 'normal' }), args);
});

// The two server names come from the module under test, never spelled here: a hand-written copy
// of the memory server's name could drift from CORE_MCP_SERVERS, and this tree's layout-literal
// lint (rightly) treats a bare project-name string in a test as a new literal site.
const [MEMORY_SERVER, COMPANION_SERVER] = CORE_MCP_SERVERS;

// A
// profile that resolves FEWER servers than it names is a defect to report, not a state to pass
// through quietly. Before this warning, a box whose ~/.claude.json declared no memory-server
// entry produced a normal-looking session with no memory server, and the empty config was
// invisible -- that silence is what cost the investigation its three hours.
test('a core profile that resolves fewer servers than it names warns once, naming profile, counts and the config path read', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-mcp-profile-warn-'));
  const cwd = path.join(root, 'proj');
  fs.mkdirSync(cwd, { recursive: true });
  // Only the memory server is declared; the companion core server is simply missing.
  fs.writeFileSync(path.join(root, '.claude.json'), JSON.stringify({ mcpServers: { [MEMORY_SERVER]: { command: 'node' } } }));
  const warnings = [];
  const originalWarn = console.warn;
  console.warn = (...args) => { warnings.push(args.map(String).join(' ')); };
  let servers;
  try {
    servers = resolveCoreClaudeMcpServers(CORE_MCP_SERVERS, { homeDir: root, cwd });
  } finally {
    console.warn = originalWarn;
    fs.rmSync(root, { recursive: true, force: true });
  }
  // Observability only: the warning changes nothing about the result.
  assert.deepEqual(servers, { [MEMORY_SERVER]: { command: 'node' } });
  assert.equal(warnings.length, 1, `expected exactly one warning, got ${JSON.stringify(warnings)}`);
  assert.match(warnings[0], /\[mcp-profile\] profile=core resolved 1 of 2 servers from /, warnings[0]);
  assert.ok(warnings[0].includes(path.join(root, '.claude.json')), warnings[0]);
});

// The counterpart rule: a profile that resolves everything -- and the null-names 'full' profile,
// which names no set to fall short of -- must stay silent. A warning on the healthy path would be
// a log line on every session create.
test('a fully-resolved profile, and the null-names full profile, stay silent', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-mcp-profile-quiet-'));
  const cwd = path.join(root, 'proj');
  fs.mkdirSync(cwd, { recursive: true });
  fs.writeFileSync(path.join(root, '.claude.json'), JSON.stringify({
    mcpServers: { [MEMORY_SERVER]: { command: 'node' }, [COMPANION_SERVER]: { command: 'node' } },
  }));
  const allCore = [...CORE_MCP_SERVERS].sort();
  const warnings = [];
  const originalWarn = console.warn;
  console.warn = (...args) => { warnings.push(args.map(String).join(' ')); };
  try {
    assert.deepEqual(Object.keys(resolveCoreClaudeMcpServers(CORE_MCP_SERVERS, { homeDir: root, cwd })).sort(), allCore);
    assert.deepEqual(Object.keys(resolveCoreClaudeMcpServers(null, { homeDir: root, cwd })).sort(), allCore);
  } finally {
    console.warn = originalWarn;
    fs.rmSync(root, { recursive: true, force: true });
  }
  assert.deepEqual(warnings, []);
});

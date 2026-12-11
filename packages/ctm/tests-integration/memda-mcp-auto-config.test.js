'use strict';

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  ensureMemdaMcpForAgentSession,
  isMemdaMcpConfiguredFor,
  isMcpCapableAgentCommand,
  _resetMemdaMcpAutoConfigState,
} = require('../lib/memda-mcp-auto-config');
const {
  ensureMcpIntegrations,
  memdaMcpStdioConfig,
  memdaMcpStdioScript,
  memdaMcpUrl,
} = require('@memda/agent/lib/mcp-integration');

let testHome;
let prevLocksDir;

function logger() {
  return { log() {}, warn() {} };
}

// The operation-scoped evidence root `ensureMcpIntegrations` writes under the
// caller's own HOME (fixture HOMEs only).
function snapshotDirs(homeDir) {
  const root = path.join(homeDir, '.memda', 'live-data', 'mcp-gateway-snapshots');
  return fs.existsSync(root) ? fs.readdirSync(root) : [];
}

function assertMemdaStdioConfig(entry) {
  const expected = memdaMcpStdioConfig();
  assert.equal(entry.type, 'stdio');
  assert.equal(entry.command, expected.command);
  assert.deepEqual(entry.args, expected.args);
}

function assertMemdaHttpConfig(entry, port) {
  assert.equal(entry.type, 'http');
  assert.equal(entry.url, memdaMcpUrl(port));
}

describe('memda-mcp-auto-config', () => {
  beforeEach(() => {
    _resetMemdaMcpAutoConfigState();
    testHome = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-mcp-'));
    // Point the client-config lock at a fixture dir under this test's
    // own tmp home — the real ~/.memda/locks must never be touched.
    prevLocksDir = process.env.MEMDA_LOCKS_DIR;
    process.env.MEMDA_LOCKS_DIR = path.join(testHome, '.memda-locks');
  });

  afterEach(() => {
    if (prevLocksDir === undefined) delete process.env.MEMDA_LOCKS_DIR;
    else process.env.MEMDA_LOCKS_DIR = prevLocksDir;
    fs.rmSync(testHome, { recursive: true, force: true });
    _resetMemdaMcpAutoConfigState();
  });

  it('recognizes Claude and Codex agent commands', async () => {
    assert.equal(isMcpCapableAgentCommand('claude'), true);
    assert.equal(isMcpCapableAgentCommand('/opt/homebrew/bin/codex'), true);
    assert.equal(isMcpCapableAgentCommand('bash'), false);
  });

  it('repairs Memda MCP config before a Claude agent launch (default transport = stdio)', async () => {
    fs.writeFileSync(path.join(testHome, '.claude.json'), JSON.stringify({
      projects: { '/repo': { trustLevel: 'trusted' } },
    }));

    const result = await ensureMemdaMcpForAgentSession({
      cmd: 'claude',
      memdaPort: 4567,
      homeDir: testHome,
      env: { HOME: testHome },
      logger: logger(),
      minIntervalMs: 0,
    });

    assert.equal(result.changed, 1);
    assert.equal(result.instructionChanged, 1);
    const config = JSON.parse(fs.readFileSync(path.join(testHome, '.claude.json'), 'utf8'));
    assert.equal(config.projects['/repo'].trustLevel, 'trusted');
    assertMemdaStdioConfig(config.mcpServers['memda']);
    assert.equal(fs.existsSync(path.join(testHome, '.claude', 'mcp.json')), false);
    const instructions = fs.readFileSync(path.join(testHome, '.claude', 'CLAUDE.md'), 'utf8');
    assert.match(instructions, /Memda MCP Memory Routing/);
    assert.match(instructions, /private, remembered, or work-context question/);
  });

  it('repairs Codex MCP config before a Codex agent launch (default transport = stdio)', async () => {
    fs.mkdirSync(path.join(testHome, '.codex'), { recursive: true });
    fs.writeFileSync(path.join(testHome, '.codex', 'config.toml'), 'model = "gpt-5"\n');

    const result = await ensureMemdaMcpForAgentSession({
      cmd: '/usr/local/bin/codex',
      memdaPort: 4567,
      homeDir: testHome,
      env: { HOME: testHome },
      logger: logger(),
      minIntervalMs: 0,
    });

    assert.equal(result.changed, 1);
    assert.equal(result.instructionChanged, 1);
    const config = fs.readFileSync(path.join(testHome, '.codex', 'config.toml'), 'utf8');
    assert.match(config, /\[mcp_servers\."memda"\]/);
    assert.match(config, /memda-mcp-stdio\.js/);
    assert.match(config, /^enabled\s*=\s*true$/m);
    assert.match(config, /^command\s*=\s*/m);
    const instructions = fs.readFileSync(path.join(testHome, '.codex', 'AGENTS.md'), 'utf8');
    assert.match(instructions, /Memda MCP Memory Routing/);
    assert.match(instructions, /memda_search_sessions/);
  });

  it('still writes the stdio shim when the daemon-unreachable fallback lever is forced', async () => {
    fs.mkdirSync(path.join(testHome, '.codex'), { recursive: true });
    fs.writeFileSync(path.join(testHome, '.codex', 'config.toml'), 'model = "gpt-5"\n');

    const prev = process.env.MEMDA_MCP_TRANSPORT_STDIO;
    process.env.MEMDA_MCP_TRANSPORT_STDIO = '1';
    try {
      const result = await ensureMemdaMcpForAgentSession({
        cmd: '/usr/local/bin/codex',
        memdaPort: 4567,
        homeDir: testHome,
        env: { HOME: testHome },
        logger: logger(),
        minIntervalMs: 0,
      });

      assert.equal(result.changed, 1);
      const config = fs.readFileSync(path.join(testHome, '.codex', 'config.toml'), 'utf8');
      assert.match(config, new RegExp(`command = "${process.execPath.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&')}"`));
      assert.match(config, new RegExp(`args = \\["${memdaMcpStdioScript().replace(/[\\^$.*+?()[\]{}|]/g, '\\$&')}"\\]`));
    } finally {
      if (prev === undefined) delete process.env.MEMDA_MCP_TRANSPORT_STDIO;
      else process.env.MEMDA_MCP_TRANSPORT_STDIO = prev;
    }
  });

  it('skips when disabled by environment', async () => {
    fs.mkdirSync(path.join(testHome, '.claude'), { recursive: true });

    const result = await ensureMemdaMcpForAgentSession({
      cmd: 'claude',
      memdaPort: 4567,
      homeDir: testHome,
      env: { HOME: testHome, MEMDA_MCP_AUTO_CONFIG: '0' },
      logger: logger(),
      minIntervalMs: 0,
    });

    assert.equal(result.skipped, 'disabled');
    assert.equal(fs.existsSync(path.join(testHome, '.claude.json')), false);
    assert.equal(fs.existsSync(path.join(testHome, '.claude', 'mcp.json')), false);
    assert.equal(fs.existsSync(path.join(testHome, '.claude', 'CLAUDE.md')), false);
  });

  it('does not let transient dev CTM instances rewrite global agent MCP config', async () => {
    fs.mkdirSync(path.join(testHome, '.codex'), { recursive: true });

    const result = await ensureMemdaMcpForAgentSession({
      cmd: 'codex',
      memdaPort: 4721,
      homeDir: testHome,
      env: { HOME: testHome, CTM_INSTANCE_TAG: 'dev-4720' },
      logger: logger(),
      minIntervalMs: 0,
    });

    assert.equal(result.skipped, 'transient_instance');
    assert.equal(fs.existsSync(path.join(testHome, '.codex', 'config.toml')), false);
    assert.equal(fs.existsSync(path.join(testHome, '.codex', 'AGENTS.md')), false);
  });

  it('allows explicit MCP auto-config in dev when requested', async () => {
    fs.mkdirSync(path.join(testHome, '.codex'), { recursive: true });

    const result = await ensureMemdaMcpForAgentSession({
      cmd: 'codex',
      memdaPort: 4721,
      homeDir: testHome,
      env: { HOME: testHome, CTM_INSTANCE_TAG: 'dev-4720', MEMDA_MCP_AUTO_CONFIG: '1' },
      logger: logger(),
      minIntervalMs: 0,
    });

    assert.equal(result.changed, 1);
    const config = fs.readFileSync(path.join(testHome, '.codex', 'config.toml'), 'utf8');
    assert.match(config, /\[mcp_servers\."memda"\]/);
    assert.match(config, /memda-mcp-stdio\.js/);
  });

  it('throttles repeated repair attempts', async () => {
    fs.writeFileSync(path.join(testHome, '.claude.json'), JSON.stringify({ projects: {} }));

    const first = await ensureMemdaMcpForAgentSession({
      cmd: 'claude',
      memdaPort: 4567,
      homeDir: testHome,
      env: { HOME: testHome },
      logger: logger(),
      now: 1000,
    });
    const second = await ensureMemdaMcpForAgentSession({
      cmd: 'claude',
      memdaPort: 4567,
      homeDir: testHome,
      env: { HOME: testHome },
      logger: logger(),
      now: 1500,
    });

    assert.equal(first.changed, 1);
    assert.equal(first.instructionChanged, 1);
    assert.equal(second.skipped, 'throttled');
  });

  // -------------------------------------------------------------------------
  // The shared-integrity path: a core/lock refusal is NONFATAL
  // for the caller, writes nothing, and never leaks a raw loader/path message.
  // -------------------------------------------------------------------------
  it('a malformed client config refusal is nonfatal, writes nothing and leaks no path', async () => {
    const claudePath = path.join(testHome, '.claude.json');
    const malformed = '{ "mcpServers": { "memda": ';
    fs.writeFileSync(claudePath, malformed);

    const result = await ensureMemdaMcpForAgentSession({
      cmd: 'claude',
      memdaPort: 4567,
      homeDir: testHome,
      env: { HOME: testHome },
      logger: logger(),
      minIntervalMs: 0,
    });

    // Nonfatal: the caller gets a result object, never a thrown exception.
    assert.ok(result, 'the auto-config caller always resolves');
    assert.equal(result.changed, undefined, 'a refusal reports no successful change count');
    assert.equal(typeof result.error, 'string', 'the refusal is reported as a fixed message');

    // No raw loader/path/stack text escapes to the caller.
    assert.ok(!result.error.includes(testHome), `no raw path: ${result.error}`);
    assert.ok(!/ at .*:\d+:\d+/.test(result.error), `no stack frames: ${result.error}`);
    assert.match(result.error, /client configuration/i);

    // Zero configuration writes: the malformed bytes are preserved exactly.
    assert.equal(fs.readFileSync(claudePath, 'utf8'), malformed, 'a refusal never rewrites the file');
    assert.equal(fs.existsSync(path.join(testHome, '.codex', 'config.toml')), false);
  });

  it('a tombstoned target is left absent and reported without fabricating a change', async () => {
    fs.mkdirSync(path.join(testHome, '.memda'), { recursive: true });
    fs.writeFileSync(path.join(testHome, '.memda', 'mcp-removed.json'),
      JSON.stringify({ removed: ['claude-code-user:memda'] }));
    fs.writeFileSync(path.join(testHome, '.claude.json'), JSON.stringify({ mcpServers: {} }));
    const claudePath = path.join(testHome, '.claude.json');
    const before = fs.readFileSync(claudePath, 'utf8');

    const result = await ensureMemdaMcpForAgentSession({
      cmd: 'claude',
      memdaPort: 4567,
      homeDir: testHome,
      env: { HOME: testHome },
      logger: logger(),
      minIntervalMs: 0,
    });

    assert.ok(result);
    assert.equal(fs.readFileSync(claudePath, 'utf8'), before, 'a tombstoned target is never re-added');
    const claudeRow = (result.results || []).find((row) => row.tool === 'Claude Code User');
    if (claudeRow) assert.equal(claudeRow.action, 'tombstoned');
  });

  // -------------------------------------------------------------------------
  // This CTM path and the daemon/HTTP path reach the SAME
  // ensureMcpIntegrations implementation, so once the first writer has
  // emitted the own tuple the other order is a byte/inode no-op: the second
  // writer must report `already_configured` and write no snapshot at all.
  // -------------------------------------------------------------------------
  it('the CTM ensure and the daemon ensure agree — the second order is a no-op', async () => {
    fs.writeFileSync(path.join(testHome, '.claude.json'), JSON.stringify({
      projects: { '/repo': { trustLevel: 'trusted' } },
    }));
    const claudePath = path.join(testHome, '.claude.json');

    // Order A: CTM's pre-launch auto-config (the maintenance caller).
    const ctmResult = await ensureMemdaMcpForAgentSession({
      cmd: 'claude',
      memdaPort: 4567,
      homeDir: testHome,
      env: { HOME: testHome },
      logger: logger(),
      minIntervalMs: 0,
    });
    assert.equal(ctmResult.changed, 1);

    const afterCtm = fs.readFileSync(claudePath, 'utf8');
    const afterCtmStat = fs.statSync(claudePath);
    const snapshotBefore = snapshotDirs(testHome).length;
    assert.equal(snapshotBefore, 1, 'the first writer records exactly one snapshot');

    // Order B: the daemon/HTTP caller of the SAME function.
    const daemonRows = await ensureMcpIntegrations(4567, {
      homeDir: testHome,
      includeAgentInstructions: false,
      includeProjectConfigs: false,
    });
    assert.equal(
      daemonRows.find((row) => row.tool === 'Claude Code User').action,
      'already_configured',
      'the daemon order is a no-op after CTM already emitted the tuple',
    );
    assert.equal(fs.readFileSync(claudePath, 'utf8'), afterCtm, 'bytes are unchanged');
    assert.equal(fs.statSync(claudePath).ino, afterCtmStat.ino, 'the inode is preserved');
    assert.equal(snapshotDirs(testHome).length, snapshotBefore, 'no snapshot is fabricated');

    // ...and a repeated CTM order is a no-op too.
    const ctmAgain = await ensureMemdaMcpForAgentSession({
      cmd: 'claude',
      memdaPort: 4567,
      homeDir: testHome,
      env: { HOME: testHome },
      logger: logger(),
      minIntervalMs: 0,
    });
    assert.equal(ctmAgain.changed, 0);
    assert.equal(fs.readFileSync(claudePath, 'utf8'), afterCtm);
  });
});

// ---------------------------------------------------------------------------
// The READ-ONLY
// "is this agent's Memda MCP entry exactly configured?" predicate the box's managed-skill install
// passes to the installer. The detector is stubbed — the real one answers `wrong_command` from any
// checkout but the serving one, and these tests are about the mapping, not the machine.
// ---------------------------------------------------------------------------
describe('isMemdaMcpConfiguredFor', () => {
  /** A stand-in for packages/agent/lib/mcp-integration with one observable `detectMcpIntegrations`. */
  function integrationOf(rows) {
    return () => ({
      detectMcpIntegrations(memdaPort, opts) {
        integrationOf.seen.push({ memdaPort, opts });
        return rows;
      },
    });
  }
  integrationOf.seen = [];

  beforeEach(() => {
    integrationOf.seen = [];
  });

  it('requires kind/tool/status to match exactly, per agent', () => {
    const rows = [
      { kind: 'mcp_config', tool: 'Claude Code User', status: 'configured' },
      { kind: 'mcp_config', tool: 'Codex', status: 'configured' },
      { kind: 'agent_instructions', tool: 'Codex', status: 'configured' },
    ];
    assert.equal(isMemdaMcpConfiguredFor('codex', { memdaPort: 3457, homeDir: testHome, loadIntegration: integrationOf(rows) }), true);
    assert.equal(isMemdaMcpConfiguredFor('claude', { memdaPort: 3457, homeDir: testHome, loadIntegration: integrationOf(rows) }), true);
    assert.deepEqual(integrationOf.seen[0], { memdaPort: 3457, opts: { homeDir: testHome } },
      'the detector is asked for this home, not the real one');
  });

  it('a non-`configured` status is false (wrong_command / not_configured / invalid_config)', () => {
    for (const status of ['wrong_command', 'not_configured', 'wrong_port', 'invalid_config', 'tombstoned', 'not_installed']) {
      const rows = [{ kind: 'mcp_config', tool: 'Codex', status }];
      assert.equal(isMemdaMcpConfiguredFor('codex', { memdaPort: 3457, loadIntegration: integrationOf(rows) }), false, status);
    }
    // A Claude row never satisfies `codex` (the tool names are not interchangeable).
    const claudeOnly = [{ kind: 'mcp_config', tool: 'Claude Code User', status: 'configured' }];
    assert.equal(isMemdaMcpConfiguredFor('codex', { memdaPort: 3457, loadIntegration: integrationOf(claudeOnly) }), false);
    // Neither does a non-mcp_config row that happens to carry the tool name.
    const otherKind = [{ kind: 'agent_instructions', tool: 'Codex', status: 'configured' }];
    assert.equal(isMemdaMcpConfiguredFor('codex', { memdaPort: 3457, loadIntegration: integrationOf(otherKind) }), false);
  });

  it('never throws: a detect fault, or a module that fails to load, is reported and answers false', () => {
    const boom = new Error('detector blew up');
    const reported = [];
    const throwing = () => ({ detectMcpIntegrations() { throw boom; } });
    assert.equal(isMemdaMcpConfiguredFor('codex', { memdaPort: 1, report: (e) => reported.push(e), loadIntegration: throwing }), false);
    assert.deepEqual(reported, [boom], 'the fault reached the report sink exactly once');

    const loadFault = () => { throw new Error('cannot load packages/agent/lib/mcp-integration'); };
    assert.equal(isMemdaMcpConfiguredFor('codex', { memdaPort: 1, loadIntegration: loadFault }), false, 'no report fn: still false, still no throw');

    // A module missing the detector (an older/newer memda) is false, not a TypeError.
    assert.equal(isMemdaMcpConfiguredFor('codex', { memdaPort: 1, loadIntegration: () => ({}) }), false);
  });

  it('an unknown agent is false and never reaches the detector', () => {
    let calls = 0;
    const loadIntegration = () => ({ detectMcpIntegrations() { calls += 1; return [{ kind: 'mcp_config', tool: 'Codex', status: 'configured' }]; } });
    assert.equal(isMemdaMcpConfiguredFor('dsh', { memdaPort: 3457, loadIntegration }), false);
    assert.equal(isMemdaMcpConfiguredFor('', { memdaPort: 3457, loadIntegration }), false);
    assert.equal(isMemdaMcpConfiguredFor(undefined, { memdaPort: 3457, loadIntegration }), false);
    assert.equal(calls, 0);
  });

  it('passes an empty options object when no homeDir is given (the detector defaults it)', () => {
    isMemdaMcpConfiguredFor('codex', { memdaPort: 9, loadIntegration: integrationOf([]) });
    assert.deepEqual(integrationOf.seen, [{ memdaPort: 9, opts: {} }]);
  });
});

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');

const {
  AGENT_INSTRUCTIONS_BEGIN,
  AGENT_INSTRUCTIONS_END,
  detectAgentMemoryInstructions,
  ensureAgentMemoryInstructions,
  detectMcpIntegrations,
  getMcpAutoConfigSkipReason,
  injectMcpConfigs,
  memdaAgentMemoryInstructions,
  memdaMcpConfig,
  memdaMcpStdioConfig,
  memdaMcpStdioScript,
  memdaMcpUrl,
} = require('../lib/mcp-integration');
const { STDIO_PROXY_CALLER_ENV } = require('../lib/stdio-proxy-env');
const { projectDirs } = require('../../../tools/lib-repo-layout');

let testHome;
let prevLocksDir;

function setup() {
  testHome = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-inject-test-'));
  // Point the client-config lock at a fixture dir under this test's own
  // tmp home — the real ~/.memda/locks must never be touched by a test run.
  prevLocksDir = process.env.MEMDA_LOCKS_DIR;
  process.env.MEMDA_LOCKS_DIR = path.join(testHome, '.memda-locks');
}

function teardown() {
  if (prevLocksDir === undefined) delete process.env.MEMDA_LOCKS_DIR;
  else process.env.MEMDA_LOCKS_DIR = prevLocksDir;
  if (testHome) fs.rmSync(testHome, { recursive: true, force: true });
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

describe('injectMcpConfigs', () => {
  beforeEach(setup);
  afterEach(teardown);

  it('configures Claude Code user-scope ~/.claude.json without dirtying project files (default transport = stdio)', async () => {
    fs.writeFileSync(path.join(testHome, '.claude.json'), JSON.stringify({
      projects: { '/repo': { trustLevel: 'trusted' } },
    }));

    const results = await injectMcpConfigs(3457, testHome);
    const claudeResult = results.find(r => r.tool === 'Claude Code User');
    assert.equal(claudeResult.action, 'added');
    assert.equal(claudeResult.transport, 'stdio');

    const config = JSON.parse(fs.readFileSync(path.join(testHome, '.claude.json'), 'utf8'));
    assert.equal(config.projects['/repo'].trustLevel, 'trusted');
    assertMemdaStdioConfig(config.mcpServers['memda']);
    assert.equal(fs.existsSync(path.join(testHome, '.claude', 'mcp.json')), false);
  });

  it('can explicitly configure Claude Code project-scope .mcp.json (default transport = stdio)', async () => {
    const projectDir = path.join(testHome, 'project');
    fs.mkdirSync(projectDir, { recursive: true });

    const results = await injectMcpConfigs(3457, testHome, { projectDir, includeProjectConfigs: true });
    const claudeResult = results.find(r => r.tool === 'Claude Code Project');
    assert.equal(claudeResult.action, 'added');

    const config = JSON.parse(fs.readFileSync(path.join(projectDir, '.mcp.json'), 'utf8'));
    assertMemdaStdioConfig(config.mcpServers['memda']);
  });

  it('still writes the stdio shim when explicitly requested (opts.transport fallback)', async () => {
    fs.writeFileSync(path.join(testHome, '.claude.json'), JSON.stringify({
      projects: { '/repo': { trustLevel: 'trusted' } },
    }));

    const results = await injectMcpConfigs(3457, testHome, { transport: 'stdio' });
    const claudeResult = results.find(r => r.tool === 'Claude Code User');
    assert.equal(claudeResult.action, 'added');
    assert.equal(claudeResult.transport, 'stdio');

    const config = JSON.parse(fs.readFileSync(path.join(testHome, '.claude.json'), 'utf8'));
    assertMemdaStdioConfig(config.mcpServers['memda']);
  });

  it('still writes the stdio shim when MEMDA_MCP_TRANSPORT_STDIO forces it (env lever, no opts)', async () => {
    fs.writeFileSync(path.join(testHome, '.claude.json'), JSON.stringify({
      projects: { '/repo': { trustLevel: 'trusted' } },
    }));

    const prev = process.env.MEMDA_MCP_TRANSPORT_STDIO;
    process.env.MEMDA_MCP_TRANSPORT_STDIO = '1';
    try {
      const results = await injectMcpConfigs(3457, testHome);
      const claudeResult = results.find(r => r.tool === 'Claude Code User');
      assert.equal(claudeResult.transport, 'stdio');
      const config = JSON.parse(fs.readFileSync(path.join(testHome, '.claude.json'), 'utf8'));
      assertMemdaStdioConfig(config.mcpServers['memda']);
    } finally {
      if (prev === undefined) delete process.env.MEMDA_MCP_TRANSPORT_STDIO;
      else process.env.MEMDA_MCP_TRANSPORT_STDIO = prev;
    }
  });

  it('skips when tool dir does not exist', async () => {
    const results = await injectMcpConfigs(3457, testHome);
    const cursorResult = results.find(r => r.tool === 'Cursor');
    assert.equal(cursorResult.action, 'not_installed');
  });

  it('an orphan transport field pointing at the EXACT own script OUTSIDE the own namespace refuses', async () => {
    // A single, valid, transport-shaped lookalike in ANOTHER server namespace
    // is unproven ownership: it must refuse (bytes preserved), never be
    // silently rewritten or stripped.
    const codexDir = path.join(testHome, '.codex');
    fs.mkdirSync(codexDir, { recursive: true });
    const codexPath = path.join(codexDir, 'config.toml');
    const original = [
      '[mcp_servers."other"]',
      `command = "${memdaMcpStdioConfig().command}"`,
      `args = ["${memdaMcpStdioScript()}"]`,
      '',
    ].join('\n');
    fs.writeFileSync(codexPath, original);

    await assert.rejects(
      () => injectMcpConfigs(4567, testHome),
      (error) => error && error.code === 'CLIENT_CONFIG_CONFLICT',
    );
    assert.equal(fs.readFileSync(codexPath, 'utf8'), original, 'the lookalike bytes are preserved');
  });

  it('comments and unrelated strings mentioning the own script never refuse', async () => {
    // Native + semantic detection: a comment, an unrelated table and an
    // unrelated string are NOT owned fragments, so the plan proceeds and every
    // one of those bytes survives.
    const codexDir = path.join(testHome, '.codex');
    fs.mkdirSync(codexDir, { recursive: true });
    const codexPath = path.join(codexDir, 'config.toml');
    fs.writeFileSync(codexPath, [
      `# note: we once used ${memdaMcpStdioScript()} here`,
      '[otel]',
      'exporter = { otlp-http = { endpoint = "http://localhost:4567", protocol = "json" } }',
      `notify = ["node", "${memdaMcpStdioScript()}", "4567", "stop"]`,
      '',
    ].join('\n'));

    const results = await injectMcpConfigs(4567, testHome);
    assert.ok(results.find((row) => row.tool === 'Codex'));
    const config = fs.readFileSync(codexPath, 'utf8');
    assert.match(config, /# note: we once used/, 'the comment survives verbatim');
    assert.match(config, /\[otel\]/, 'the unrelated table survives');
    assert.equal(config.includes(`notify = ["node", "${memdaMcpStdioScript()}", "4567", "stop"]`), true);
    assert.match(config, /\[mcp_servers\."memda"\]/, 'the own block is present');
  });

  it('an own HTTP entry at a DIFFERENT port refuses (typed conflict, bytes preserved)', async () => {
    // The finite own-HTTP authority is the complete source-generated shape at
    // the EXACT currently requested URL. An arbitrary old port is an unproven
    // lookalike, so the mutation refuses instead of rewriting bytes it cannot
    // prove it owns (no loopback-URL/basename heuristic).
    const claudePath = path.join(testHome, '.claude.json');
    const original = JSON.stringify({
      mcpServers: { 'memda': { type: 'http', url: 'http://localhost:9999/mcp' }, other: { type: 'http', url: 'http://x' } },
    }, null, 2) + '\n';
    fs.writeFileSync(claudePath, original);

    await assert.rejects(
      () => injectMcpConfigs(3457, testHome, { transport: 'http' }),
      (error) => error && error.code === 'CLIENT_CONFIG_CONFLICT',
    );
    assert.equal(fs.readFileSync(claudePath, 'utf8'), original, 'a wrong-port own entry is never rewritten');
  });

  it('the EXACT current-port own HTTP entry is a byte-identical no-op', async () => {
    const claudePath = path.join(testHome, '.claude.json');
    fs.writeFileSync(claudePath, JSON.stringify({
      mcpServers: { 'memda': memdaMcpConfig(3457, { transport: 'http' }), other: { type: 'http', url: 'http://x' } },
    }));
    const before = fs.readFileSync(claudePath, 'utf8');

    const results = await injectMcpConfigs(3457, testHome, { transport: 'http' });
    assert.equal(results.find(r => r.tool === 'Claude Code User').action, 'already_configured');
    assert.equal(fs.readFileSync(claudePath, 'utf8'), before);
  });

  it('skips when already configured with same http server when explicitly requested', async () => {
    fs.writeFileSync(path.join(testHome, '.claude.json'), JSON.stringify({
      mcpServers: { 'memda': memdaMcpConfig(3457, { transport: 'http' }) },
    }));

    const results = await injectMcpConfigs(3457, testHome, { transport: 'http' });
    const claudeResult = results.find(r => r.tool === 'Claude Code User');
    assert.equal(claudeResult.action, 'already_configured');
    assert.equal(claudeResult.transport, 'http');
  });

  it('skips when already configured with same stdio server (explicit override)', async () => {
    fs.writeFileSync(path.join(testHome, '.claude.json'), JSON.stringify({
      mcpServers: { 'memda': memdaMcpStdioConfig() },
    }));

    const results = await injectMcpConfigs(3457, testHome, { transport: 'stdio' });
    const claudeResult = results.find(r => r.tool === 'Claude Code User');
    assert.equal(claudeResult.action, 'already_configured');
  });

  it('preserves existing Claude Code user config while adding mcpServers', async () => {
    fs.writeFileSync(path.join(testHome, '.claude.json'), JSON.stringify({
      projects: { '/repo': { trustLevel: 'trusted' } },
      mcpServers: { existing: { type: 'http', url: 'http://example.invalid/mcp' } },
    }));

    const results = await injectMcpConfigs(4567, testHome);
    const globalResult = results.find(r => r.tool === 'Claude Code User');
    assert.equal(globalResult.action, 'added');

    const config = JSON.parse(fs.readFileSync(path.join(testHome, '.claude.json'), 'utf8'));
    assert.equal(config.projects['/repo'].trustLevel, 'trusted');
    assert.equal(config.mcpServers.existing.url, 'http://example.invalid/mcp');
    assertMemdaStdioConfig(config.mcpServers['memda']);
  });

  it('configures Codex TOML without removing existing project trust entries (default transport = stdio)', async () => {
    const codexDir = path.join(testHome, '.codex');
    fs.mkdirSync(codexDir, { recursive: true });
    fs.writeFileSync(path.join(codexDir, 'config.toml'), [
      'model = "gpt-5"',
      '',
      '[projects."/repo"]',
      'trust_level = "trusted"',
      '',
    ].join('\n'));

    const results = await injectMcpConfigs(4567, testHome);
    const codexResult = results.find(r => r.tool === 'Codex');
    assert.equal(codexResult.action, 'added');
    assert.equal(codexResult.transport, 'stdio');

    const config = fs.readFileSync(path.join(codexDir, 'config.toml'), 'utf8');
    assert.match(config, /\[projects\."\/repo"\]/);
    assert.match(config, /\[mcp_servers\."memda"\]/);
    assert.match(config, /^command = /m);
    assert.match(config, /memda-mcp-stdio\.js/);
  });

  it('configures Codex TOML with the stdio shim when explicitly requested', async () => {
    const codexDir = path.join(testHome, '.codex');
    fs.mkdirSync(codexDir, { recursive: true });
    fs.writeFileSync(path.join(codexDir, 'config.toml'), [
      'model = "gpt-5"',
      '',
      '[projects."/repo"]',
      'trust_level = "trusted"',
      '',
    ].join('\n'));

    const results = await injectMcpConfigs(4567, testHome, { transport: 'stdio' });
    const codexResult = results.find(r => r.tool === 'Codex');
    assert.equal(codexResult.action, 'added');
    assert.equal(codexResult.transport, 'stdio');

    const config = fs.readFileSync(path.join(codexDir, 'config.toml'), 'utf8');
    assert.match(config, /\[projects\."\/repo"\]/);
    assert.match(config, /\[mcp_servers\."memda"\]/);
    assert.match(config, new RegExp(`command = "${process.execPath.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&')}"`));
    assert.match(config, new RegExp(`args = \\["${memdaMcpStdioScript().replace(/[\\^$.*+?()[\]{}|]/g, '\\$&')}"\\]`));
  });

  it('repeated Codex config injects are idempotent (no orphan args/enabled accumulation)', async () => {
    // Regression: the memda block regex carried a /m flag that made `$` mean
    // end-of-line, so every upsert stripped only `command = ...` and left
    // `args = ...` / `enabled = true` orphaned. After enough launches the
    // duplicate top-level keys produced a TOML parse error and broke `codex
    // resume`. Exercised against the stdio form (explicit override) since
    // that is the shape the orphan fragments take.
    const codexDir = path.join(testHome, '.codex');
    fs.mkdirSync(codexDir, { recursive: true });
    fs.writeFileSync(path.join(codexDir, 'config.toml'), [
      'model = "gpt-5"',
      '',
      '[projects."/repo"]',
      'trust_level = "trusted"',
      '',
      '[otel]',
      'exporter = { otlp-http = { endpoint = "http://localhost:4567", protocol = "json" } }',
      '',
      'notify = ["node", "/tmp/codex-notify.js", "4567", "stop"]',
      '',
    ].join('\n'));

    for (let i = 0; i < 6; i++) {
      await injectMcpConfigs(4567, testHome, { transport: 'stdio' });
    }

    const config = fs.readFileSync(path.join(codexDir, 'config.toml'), 'utf8');
    // Exactly one [mcp_servers."memda"] block (no orphans, no duplicates)
    const headers = config.match(/\[mcp_servers\."memda"\]/g) || [];
    assert.equal(headers.length, 1, 'should have exactly one [mcp_servers."memda"] block');
    // The memda block must contain its three lines; the only `args = [..memda-mcp-stdio..]`
    // line in the entire file must be inside the block (no orphans).
    const argsLines = (config.match(/^args\s*=\s*\[[^\]]*memda-mcp-stdio[^\]]*\]/gm) || []).length;
    assert.equal(argsLines, 1, 'should have exactly one memda-mcp-stdio args line in the file');
    const enabledLines = (config.match(/^enabled\s*=\s*true$/gm) || []).length;
    assert.equal(enabledLines, 1, 'should have exactly one bare `enabled = true` line');
    // Existing trust entries and notify must be preserved
    assert.match(config, /\[projects\."\/repo"\]/);
    assert.match(config, /notify\s*=\s*\[/);
  });

  it('refuses malformed duplicate orphan fragments without rewriting them', async () => {
    // Simulate a config.toml already poisoned by the old buggy upsert:
    // five orphan `args=…/enabled = true` pairs sit between `[otel]` and the
    // real `[mcp_servers."memda"]` block, exactly as observed in the wild.
    // Exercised against the stdio form (explicit override) since that is the
    // shape the orphan fragments take.
    const codexDir = path.join(testHome, '.codex');
    fs.mkdirSync(codexDir, { recursive: true });
    const stdioScript = memdaMcpStdioScript();
    const orphan = `\nargs = ["${stdioScript}"]\nenabled = true\n`;
    fs.writeFileSync(path.join(codexDir, 'config.toml'), [
      '[otel]',
      'exporter = { otlp-http = { endpoint = "http://localhost:4567", protocol = "json" } }',
      '',
      'notify = ["node", "/tmp/codex-notify.js", "4567", "stop"]',
      orphan.trim(),
      '',
      orphan.trim(),
      '',
      orphan.trim(),
      '',
      orphan.trim(),
      '',
      orphan.trim(),
      '',
      `[mcp_servers."memda"]`,
      `command = "node"`,
      `args = ["${stdioScript}"]`,
      `enabled = true`,
      '',
    ].join('\n'));

    const codexPath = path.join(codexDir, 'config.toml');
    const before = fs.readFileSync(codexPath, 'utf8');

    await assert.rejects(
      injectMcpConfigs(4567, testHome, { transport: 'stdio' }),
      (error) => error.code === 'CLIENT_CONFIG_PARSE_REFUSED',
    );

    // Duplicate semantic keys make the entire document invalid. A mutation
    // refuses before effects and preserves the original recovery evidence.
    const config = fs.readFileSync(codexPath, 'utf8');
    assert.equal(config, before, 'no byte changes: unrelated orphan fragments are preserved');
    assert.match(config, /\[mcp_servers\."memda"\]/);
    const argsLines = (config.match(/^args\s*=\s*\[[^\]]*memda-mcp-stdio[^\]]*\]/gm) || []).length;
    assert.ok(argsLines >= 5, 'every pre-existing args line survives, including the orphans');
  });

  it('adds portable memory-routing instructions for Claude Code and Codex users', async () => {
    fs.mkdirSync(path.join(testHome, '.claude'), { recursive: true });
    fs.mkdirSync(path.join(testHome, '.codex'), { recursive: true });

    const results = await injectMcpConfigs(4567, testHome);
    assert.equal(results.find(r => r.tool === 'Claude Code Memory Instructions').action, 'added');
    assert.equal(results.find(r => r.tool === 'Codex Memory Instructions').action, 'added');

    const claude = fs.readFileSync(path.join(testHome, '.claude', 'CLAUDE.md'), 'utf8');
    const codex = fs.readFileSync(path.join(testHome, '.codex', 'AGENTS.md'), 'utf8');
    for (const text of [claude, codex]) {
      assert.match(text, /Memda MCP Memory Routing/);
      assert.match(text, /memda_context_hint/);
      assert.match(text, /memda_lookup_context/);
      assert.match(text, /memda_route_query/);
      assert.match(text, /memda_user_profile/);
      assert.match(text, /memda_postflight_check/);
      assert.match(text, /private, remembered, or work-context question/);
      assert.match(text, /prior sessions, previous attempts/);
      assert.match(text, /people, teams, projects/);
      assert.match(text, /writing style/);
      assert.match(text, /CODEX_THREAD_ID/);
      assert.match(text, /CTM_SESSION_ID/);
      assert.match(text, /JSON-RPC/);
      assert.match(text, /memda-mcp-stdio\.js/);
      assert.match(text, /live host tools/);
      assert.match(text, /http:\/\/localhost:4567\/mcp/);
      // The SAME authorized-delegation guidance the MCP initialize serves rides
      // the managed instructions too, so a client that reads only the marked block still
      // learns the two execution states (the memory-routing block above is unchanged).
      assert.match(text, /memda_delegate_implementation/);
      assert.match(text, /resolved_native/);
      assert.match(text, /worker_started/);
    }
  });

  // The guidance has ONE
  // source -- the light protocol leaf -- and the managed block embeds it verbatim, so the
  // initialize payload and the installed instructions can never drift apart.
  it('the managed instruction block embeds the shared protocol-leaf delegation guidance', () => {
    const { SERVER_INSTRUCTIONS, buildManagedAgentInstructions } = require('../mcp-protocol-contract');
    const block = memdaAgentMemoryInstructions(4567);
    assert.ok(block.includes(SERVER_INSTRUCTIONS), 'the marked block carries the shared guidance verbatim');
    assert.match(block, /Memda MCP Memory Routing/, 'the existing memory-routing section stays');
    assert.match(block, /never authorizes/);
    assert.match(block, /cannot intercept/);
    // Correction (lead review): the wrapper is a byte-preserving pass-through of the leaf
    // builder, so extracting the template moved the owner without changing one installed byte.
    assert.equal(block, buildManagedAgentInstructions({
      beginMarker: AGENT_INSTRUCTIONS_BEGIN,
      endMarker: AGENT_INSTRUCTIONS_END,
      stdioScript: memdaMcpStdioScript(),
      mcpUrl: memdaMcpUrl(4567),
    }));
    // ...and the wrapper's only branch (an explicit stdioScript override) still reaches the text.
    assert.match(memdaAgentMemoryInstructions(4567, { stdioScript: '/tmp/other-stdio.js' }), /\/tmp\/other-stdio\.js/);
  });

  it('updates the bounded memory-routing block without clobbering user instructions', async () => {
    fs.mkdirSync(path.join(testHome, '.codex'), { recursive: true });
    const agentsPath = path.join(testHome, '.codex', 'AGENTS.md');
    fs.writeFileSync(agentsPath, [
      '# User rules',
      'Keep this line.',
      '',
      AGENT_INSTRUCTIONS_BEGIN,
      'old memda instructions',
      '<!-- memda-memory-routing:end -->',
      '',
      'Keep the footer.',
    ].join('\n'), 'utf8');

    const first = ensureAgentMemoryInstructions(4567, { homeDir: testHome });
    assert.equal(first.find(r => r.tool === 'Codex Memory Instructions').action, 'updated');
    const updated = fs.readFileSync(agentsPath, 'utf8');
    assert.match(updated, /Keep this line/);
    assert.match(updated, /Keep the footer/);
    assert.match(updated, /memda_context_pack/);
    assert.equal((updated.match(new RegExp(AGENT_INSTRUCTIONS_BEGIN, 'g')) || []).length, 1);

    const second = ensureAgentMemoryInstructions(4567, { homeDir: testHome });
    assert.equal(second.find(r => r.tool === 'Codex Memory Instructions').action, 'already_configured');
    assert.equal(fs.readFileSync(agentsPath, 'utf8'), updated);
  });

  it('detects missing and configured memory-routing instruction files', async () => {
    fs.mkdirSync(path.join(testHome, '.codex'), { recursive: true });
    let status = detectAgentMemoryInstructions(3457, { homeDir: testHome })
      .find(r => r.tool === 'Codex Memory Instructions');
    assert.equal(status.status, 'not_configured');

    fs.writeFileSync(path.join(testHome, '.codex', 'AGENTS.md'), memdaAgentMemoryInstructions(3457), 'utf8');
    status = detectAgentMemoryInstructions(3457, { homeDir: testHome })
      .find(r => r.tool === 'Codex Memory Instructions');
    assert.equal(status.status, 'configured');
  });

  it('detects a wrong-port HTTP config when HTTP is explicitly requested', async () => {
    fs.writeFileSync(path.join(testHome, '.claude.json'), JSON.stringify({
      mcpServers: { 'memda': { type: 'http', url: 'http://localhost:9999/mcp' } },
    }));
    fs.mkdirSync(path.join(testHome, '.codex'), { recursive: true });
    fs.writeFileSync(path.join(testHome, '.codex', 'config.toml'), '[mcp_servers."memda"]\nurl = "http://localhost:9999/mcp"\n');

    const results = detectMcpIntegrations(4567, { homeDir: testHome, transport: 'http' });
    assert.equal(results.find(r => r.tool === 'Claude Code User').status, 'wrong_port');
    assert.equal(results.find(r => r.tool === 'Codex').status, 'wrong_port');
  });

  it('recognizes provider-native stdio configs as the default transport', async () => {
    fs.writeFileSync(path.join(testHome, '.claude.json'), JSON.stringify({
      mcpServers: { 'memda': memdaMcpStdioConfig() },
    }));
    fs.mkdirSync(path.join(testHome, '.codex'), { recursive: true });
    // The fixture's env_vars line is
    // built from STDIO_PROXY_CALLER_ENV so it can never drift from the list
    // the writer emits (and the drift rule requires).
    const ENV_VARS_LINE = `env_vars = [${STDIO_PROXY_CALLER_ENV.map((n) => JSON.stringify(n)).join(', ')}]`;
    fs.writeFileSync(path.join(testHome, '.codex', 'config.toml'), `[mcp_servers."memda"]\ncommand = "${process.execPath.replace(/\\/g, '\\\\')}"\nargs = ["${memdaMcpStdioScript().replace(/\\/g, '\\\\')}"]\n${ENV_VARS_LINE}\nenabled = true\n`);

    const results = detectMcpIntegrations(4567, { homeDir: testHome });
    assert.equal(results.find(r => r.tool === 'Claude Code User').status, 'configured');
    assert.equal(results.find(r => r.tool === 'Codex').status, 'configured');
  });

  it('flags old ~/.claude/mcp.json as an unsupported Claude Code config path', async () => {
    fs.mkdirSync(path.join(testHome, '.claude'), { recursive: true });
    fs.writeFileSync(path.join(testHome, '.claude', 'mcp.json'), JSON.stringify({
      mcpServers: { 'memda': { type: 'stdio', command: 'node', args: ['server.js'] } },
    }));

    const results = detectMcpIntegrations(4567, { homeDir: testHome });
    const legacy = results.find(r => r.tool === 'Claude Code Legacy');
    assert.equal(legacy.status, 'unsupported_config_path');
    assert.equal(legacy.expectedConfigPath, path.join(testHome, '.claude.json'));
  });

  it('can still configure HTTP when explicitly requested for remote clients', async () => {
    const codexDir = path.join(testHome, '.codex');
    fs.mkdirSync(codexDir, { recursive: true });

    const results = await injectMcpConfigs(4567, testHome, { transport: 'http' });
    assert.equal(results.find(r => r.tool === 'Codex').action, 'added');

    const config = fs.readFileSync(path.join(codexDir, 'config.toml'), 'utf8');
    assert.match(config, /\[mcp_servers\."memda"\]\nurl = "http:\/\/localhost:4567\/mcp"/);
  });

  it('does not clobber invalid JSON configs', async () => {
    const configPath = path.join(testHome, '.claude.json');
    fs.writeFileSync(configPath, '{ invalid json');

    await assert.rejects(injectMcpConfigs(3457, testHome),
      (error) => error.code === 'CLIENT_CONFIG_PARSE_REFUSED');
    assert.equal(fs.readFileSync(configPath, 'utf8'), '{ invalid json');
  });

  it('classifies transient dev/test instances as unsafe for user-level MCP auto-config', async () => {
    assert.equal(getMcpAutoConfigSkipReason({ CTM_INSTANCE_TAG: 'dev-4720' }), 'transient_instance');
    assert.equal(getMcpAutoConfigSkipReason({ CTM_INSTANCE_TAG: 'render-test-4872' }), 'transient_instance');
    assert.equal(getMcpAutoConfigSkipReason({ CTM_INSTANCE_TAG: 'dev-4720', MEMDA_MCP_AUTO_CONFIG: '1' }), '');
    assert.equal(getMcpAutoConfigSkipReason({ MEMDA_MCP_AUTO_CONFIG: '0' }), 'disabled');
  });

  it('classifies node --test processes and temp-root data dirs as transient (regression: suite-booted servers rewrote the real ~/.claude/CLAUDE.md)', async () => {
    // node --test stamps NODE_TEST_CONTEXT into test processes; spawned servers inherit it.
    assert.equal(getMcpAutoConfigSkipReason({ NODE_TEST_CONTEXT: 'child-process' }), 'transient_instance');
    // mkdtemp fixtures land under the OS temp root with arbitrary names the old
    // named-prefix allowlist never matched.
    assert.equal(
      getMcpAutoConfigSkipReason({ CTM_DATA_DIR: path.join(os.tmpdir(), 'ctm-test-abc123', 'data') }),
      'transient_instance'
    );
    assert.equal(
      getMcpAutoConfigSkipReason({ MEMDA_DATA_DIR: '/private/var/folders/ab/xyz/T/lifecycle-e2e-1/memda' }),
      'transient_instance'
    );
    // Explicit opt-in still wins over both signals.
    assert.equal(getMcpAutoConfigSkipReason({ NODE_TEST_CONTEXT: 'child-process', MEMDA_MCP_AUTO_CONFIG: '1' }), '');
    // A primary-shaped env stays eligible.
    assert.equal(getMcpAutoConfigSkipReason({ CTM_DATA_DIR: path.join('/Users/example-someone/src/project', projectDirs().ctm, 'data') }), '');
  });
});

describe('transport defaults', () => {
  beforeEach(setup);
  afterEach(teardown);

  function makeAllTargetDirs() {
    fs.writeFileSync(path.join(testHome, '.claude.json'), '{}');
    fs.mkdirSync(path.join(testHome, '.cursor'), { recursive: true });
    fs.mkdirSync(path.join(testHome, '.codeium', 'windsurf'), { recursive: true });
    fs.mkdirSync(path.join(testHome, 'Library', 'Application Support', 'Claude'), { recursive: true });
    // Every DETECTED target's config leaf must exist too: a detected target is
    // read (and, where a target needs it, planned) BEFORE its action is
    // reported, so a fixture that omits the file would test the wrong thing.
    fs.mkdirSync(path.join(testHome, '.codex'), { recursive: true });
    fs.writeFileSync(path.join(testHome, '.codex', 'config.toml'), '');
    for (const rel of [['.cursor', 'mcp.json'], ['.codeium', 'windsurf', 'mcp_config.json'],
      ['Library', 'Application Support', 'Claude', 'claude_desktop_config.json']]) {
      const filePath = path.join(testHome, ...rel);
      if (!fs.existsSync(filePath)) fs.writeFileSync(filePath, '{}\n');
    }
  }

  it('all local coding clients use the provider-native stdio default', async () => {
    makeAllTargetDirs();
    await injectMcpConfigs(3457, testHome);

    const claude = JSON.parse(fs.readFileSync(path.join(testHome, '.claude.json'), 'utf8'));
    assertMemdaStdioConfig(claude.mcpServers['memda']);

    for (const rel of [
      ['.cursor', 'mcp.json'],
      ['.codeium', 'windsurf', 'mcp_config.json'],
      ['Library', 'Application Support', 'Claude', 'claude_desktop_config.json'],
    ]) {
      const cfg = JSON.parse(fs.readFileSync(path.join(testHome, ...rel), 'utf8'));
      assertMemdaStdioConfig(cfg.mcpServers['memda']);
    }
  });

  it('an explicit HTTP request overrides the stdio default', async () => {
    makeAllTargetDirs();
    await injectMcpConfigs(3457, testHome, { transport: 'http' });
    const cursor = JSON.parse(fs.readFileSync(path.join(testHome, '.cursor', 'mcp.json'), 'utf8'));
    assertMemdaHttpConfig(cursor.mcpServers['memda'], 3457);
  });

  // -------------------------------------------------------------------------
  // Mutator-boundary contracts: strict opt-out handling, the
  // finite transport conversion, and the multi-target preflight that prevents an
  // earlier target from being written when a LATER one refuses.
  // -------------------------------------------------------------------------

  it('an explicitly DISABLED own entry stays byte/inode-identical and unclaimed', async () => {
    makeAllTargetDirs();
    const cursorPath = path.join(testHome, '.cursor', 'mcp.json');
    const disabled = { mcpServers: { 'memda': { type: 'stdio', command: memdaMcpStdioConfig().command, args: [memdaMcpStdioScript()], enabled: false } } };
    fs.writeFileSync(cursorPath, JSON.stringify(disabled));
    const before = fs.statSync(cursorPath);

    const results = await injectMcpConfigs(3457, testHome);

    const after = fs.readFileSync(cursorPath, 'utf8');
    assert.deepEqual(JSON.parse(after), disabled, 'a disabled own entry is never rewritten');
    assert.equal(fs.statSync(cursorPath).ino, before.ino, 'and never replaced');
    // Reported as a no-op ("already configured"), never as "added" — the
    // installer labels anything else "+ added Memda to <path>".
    const cursorRow = results.find((row) => row.tool === 'Cursor');
    assert.equal(cursorRow.action, 'already_configured');
  });

  it('a supplied invalid present cwd is a typed refusal with ZERO spawn', async () => {
    // Downstream admission is a REFUSAL contract only for a SUPPLIED invalid
    // cwd; an omitted cwd/PATH command keeps the legacy manual behavior.
    const { createDownstreamManager } = require('../lib/mcp-gateway-downstream');
    const manager = createDownstreamManager({
      servers: { bad: { class: 'shared', command: memdaMcpStdioConfig().command, args: [memdaMcpStdioScript()], cwd: 'relative/path', idleMs: 600000 } },
      inventoryCachePath: path.join(testHome, 'inventory.json'),
      minIdleMs: 0,
    });
    try {
      await assert.rejects(
        () => manager.callTool('bad', 'sess', { name: 'echo', arguments: {} }),
        (error) => /refused by config validation/.test(String(error && error.message)),
      );
      for (const state of manager._debug.keyStates.values()) {
        assert.equal(state.pid, null, 'no child is ever spawned for a refused cwd');
      }
    } finally {
      await manager.shutdown();
    }
  });

  it('a later target refusing leaves EVERY earlier target byte-identical (one all-target preflight)', async () => {
    makeAllTargetDirs();
    // A refused own entry in ONE target (a foreign command is a conflict).
    const cursorPath = path.join(testHome, '.cursor', 'mcp.json');
    const foreign = { mcpServers: { 'memda': { command: '/bin/echo', args: [] } } };
    fs.writeFileSync(cursorPath, JSON.stringify(foreign));
    const others = [
      ['.codex', 'config.toml'],
      ['.codeium', 'windsurf', 'mcp_config.json'],
      ['Library', 'Application Support', 'Claude', 'claude_desktop_config.json'],
    ];
    const before = others.map((rel) => [rel, fs.readFileSync(path.join(testHome, ...rel), 'utf8')]);

    await assert.rejects(
      () => injectMcpConfigs(3457, testHome),
      (error) => error && error.code === 'CLIENT_CONFIG_CONFLICT',
    );

    assert.equal(fs.readFileSync(cursorPath, 'utf8'), JSON.stringify(foreign), 'the refusing target is untouched');
    for (const [rel, text] of before) {
      assert.equal(fs.readFileSync(path.join(testHome, ...rel), 'utf8'), text, `${rel.join('/')} must be untouched`);
    }
  });
});

// ---------------------------------------------------------------------------
// Codex transport conversion (BOTH directions, parsed), disabled
// variants resolved BEFORE tuple repair, and the extended native/semantic
// orphan scope (root / non-MCP tables). Every case is CAUSAL against the
// pre-change source: the Codex url branch rejected an expected-stdio conversion and
// returned `exact` while the bytes were still stdio, disabled entries were
// repaired, and orphan detection only ever looked at `mcp_servers.<name>`.
// ---------------------------------------------------------------------------

const { parseClientConfig } = require('../lib/mcp-client-config');

describe('codex conversion + orphan scope', () => {
  beforeEach(setup);
  afterEach(teardown);

  function writeCodex(text) {
    fs.mkdirSync(path.join(testHome, '.codex'), { recursive: true });
    const codexPath = path.join(testHome, '.codex', 'config.toml');
    fs.writeFileSync(codexPath, text);
    return codexPath;
  }

  function stdioOwnBlock({ command, envVars = true } = {}) {
    const lines = [
      '[mcp_servers."memda"]',
      `command = ${JSON.stringify(command === undefined ? memdaMcpStdioConfig().command : command)}`,
      `args = [${JSON.stringify(memdaMcpStdioScript())}]`,
    ];
    if (envVars) lines.push(`env_vars = [${STDIO_PROXY_CALLER_ENV.map((n) => JSON.stringify(n)).join(', ')}]`);
    lines.push('enabled = true');
    return `${lines.join('\n')}\n`;
  }

  it('a Codex own stdio block converts to the CURRENT-port HTTP block (parsed round-trip)', async () => {
    const codexPath = writeCodex(`model = "gpt-5"\n\n${stdioOwnBlock()}startup_timeout_sec = 30\n`);

    const results = await injectMcpConfigs(3457, testHome, { transport: 'http' });
    const codexRow = results.find((r) => r.tool === 'Codex');
    assert.equal(codexRow.action, 'updated');
    assert.equal(codexRow.transport, 'http');

    const text = fs.readFileSync(codexPath, 'utf8');
    // Truthful bytes AND truthful parse — never a JSON-only proxy.
    const parsed = parseClientConfig(text, { format: 'toml' }).valueAt(['mcp_servers', 'memda']);
    assert.equal(parsed.url, memdaMcpUrl(3457));
    assert.equal(parsed.command, undefined, 'no stdio leftovers survive the conversion');
    assert.equal(parsed.args, undefined);
    assert.match(text, /model = "gpt-5"/, 'unrelated root keys survive');
    assert.match(text, /startup_timeout_sec = 30/, 'supported controls survive verbatim');

    // …and back: the exact current-port HTTP block converts to the canonical
    // stdio block, preserving the control region again.
    const back = await injectMcpConfigs(3457, testHome, { transport: 'stdio' });
    assert.equal(back.find((r) => r.tool === 'Codex').action, 'updated');
    const reText = fs.readFileSync(codexPath, 'utf8');
    const reParsed = parseClientConfig(reText, { format: 'toml' }).valueAt(['mcp_servers', 'memda']);
    assert.equal(reParsed.url, undefined, 'no HTTP leftovers');
    assert.equal(reParsed.command, memdaMcpStdioConfig().command);
    assert.deepEqual(reParsed.args, [memdaMcpStdioScript()]);
    assert.deepEqual(reParsed.env_vars, [...STDIO_PROXY_CALLER_ENV]);
    assert.match(reText, /startup_timeout_sec = 30/, 'the control region is preserved on the way back');
    assert.match(reText, /model = "gpt-5"/);

    // A third pass at the same transport is a true no-op.
    const before3 = fs.readFileSync(codexPath, 'utf8');
    const third = await injectMcpConfigs(3457, testHome, { transport: 'stdio' });
    assert.equal(third.find((r) => r.tool === 'Codex').action, 'already_configured');
    assert.equal(fs.readFileSync(codexPath, 'utf8'), before3);
  });

  it('a wrong-port, mixed-field or unknown-control Codex own block refuses unchanged', async () => {
    for (const block of [
      // Another port: never a recognized own HTTP tuple.
      '[mcp_servers."memda"]\nurl = "http://localhost:9999/mcp"\nenabled = true\n',
      // An explicit URL+command conflict, in either requested direction.
      `[mcp_servers."memda"]\nurl = "${memdaMcpUrl(3457)}"\ncommand = ${JSON.stringify(memdaMcpStdioConfig().command)}\nenabled = true\n`,
      // A wrong script behind an otherwise-familiar command.
      '[mcp_servers."memda"]\ncommand = "/bin/echo"\nargs = ["/tmp/not-memda-mcp-stdio.js"]\nenabled = true\n',
      // An unknown enabled control.
      `${stdioOwnBlock()}secret = "sh"\n`,
    ]) {
      const codexPath = writeCodex(block);
      const before = fs.readFileSync(codexPath, 'utf8');
      await assert.rejects(
        () => injectMcpConfigs(3457, testHome, { transport: 'stdio' }),
        (error) => error && error.code === 'CLIENT_CONFIG_CONFLICT',
        block,
      );
      assert.equal(fs.readFileSync(codexPath, 'utf8'), before, `bytes preserved: ${block}`);
    }
  });

  it('a DISABLED Codex own block (literal node / missing env_vars) is never repaired', async () => {
    for (const block of [
      // The historical literal-`node` variant, disabled.
      `[mcp_servers."memda"]\ncommand = "node"\nargs = [${JSON.stringify(memdaMcpStdioScript())}]\nenabled = false\n`,
      // The missing-env_vars variant, disabled.
      `[mcp_servers."memda"]\ncommand = ${JSON.stringify(memdaMcpStdioConfig().command)}\nargs = [${JSON.stringify(memdaMcpStdioScript())}]\nenabled = false\n`,
    ]) {
      const codexPath = writeCodex(block);
      const before = { text: fs.readFileSync(codexPath, 'utf8'), stat: fs.statSync(codexPath) };

      const results = await injectMcpConfigs(3457, testHome, { transport: 'stdio' });
      const codexRow = results.find((r) => r.tool === 'Codex');
      assert.equal(codexRow.action, 'already_configured', 'a disabled own entry is an opt-out, never "added"');
      assert.equal(fs.readFileSync(codexPath, 'utf8'), before.text, 'bytes are byte-identical');
      assert.equal(fs.statSync(codexPath).ino, before.stat.ino, 'and the inode is never replaced');
      // No ownership evidence is produced for a target that was not written.
      assert.equal(fs.existsSync(path.join(testHome, '.memda', 'live-data')), false,
        'a disabled entry produces no snapshot/evidence');
    }
  });

  it('an orphan transport field at ROOT / in a non-MCP table refuses (bytes preserved)', async () => {
    for (const block of [
      // A root-level `args` fragment (the old buggy strip left the keys behind
      // after a `[mcp_servers."memda"]` header was consumed).
      `args = [${JSON.stringify(memdaMcpStdioScript())}]\n\n[otel]\nexporter = "x"\n`,
      // The same fragment inside an unrelated table.
      `[otel]\nexporter = "x"\nargs = [${JSON.stringify(memdaMcpStdioScript())}]\n`,
    ]) {
      const codexPath = writeCodex(block);
      const before = fs.readFileSync(codexPath, 'utf8');
      await assert.rejects(
        () => injectMcpConfigs(3457, testHome, { transport: 'stdio' }),
        (error) => error && error.code === 'CLIENT_CONFIG_CONFLICT',
        block,
      );
      assert.equal(fs.readFileSync(codexPath, 'utf8'), before, `the fragment bytes are preserved: ${block}`);
    }
  });

  it('a legit other MCP entry, unrelated opaque values, arrays and comments never refuse', async () => {
    const codexPath = writeCodex([
      `# note: ${memdaMcpStdioScript()} used to live here`,
      'model = "gpt-5"',
      '',
      '[otel]',
      'exporter = { otlp-http = { endpoint = "http://localhost:4567", protocol = "json" } }',
      'started = 2026-01-01T00:00:00Z',
      'notify = ["node", "/tmp/codex-notify.js", "4567", "stop"]',
      '',
      '[mcp_servers."other"]',
      'command = "/usr/local/bin/other-mcp"',
      'args = ["--serve"]',
      'enabled = true',
      '',
    ].join('\n'));

    const results = await injectMcpConfigs(3457, testHome, { transport: 'stdio' });
    assert.equal(results.find((r) => r.tool === 'Codex').action, 'added');

    const text = fs.readFileSync(codexPath, 'utf8');
    assert.match(text, /# note: /, 'the comment survives verbatim');
    assert.match(text, /started = 2026-01-01T00:00:00Z/, 'an unrelated native date is preserved, never coerced');
    assert.match(text, /notify = \["node", "\/tmp\/codex-notify\.js"/, 'an unrelated string array is preserved');
    assert.match(text, /\[mcp_servers\."other"\]/, 'a legitimate other MCP entry is untouched');
    assert.match(text, /command = "\/usr\/local\/bin\/other-mcp"/);
    assert.match(text, /\[mcp_servers\."memda"\]/, 'the own block is appended');
  });

  it('a nested tools sub-table is preserved verbatim and never swallows the own enabled flag', async () => {
    const codexPath = writeCodex([
      '[mcp_servers."memda"]',
      `command = ${JSON.stringify(memdaMcpStdioConfig().command)}`,
      `args = [${JSON.stringify(memdaMcpStdioScript())}]`,
      `env_vars = [${STDIO_PROXY_CALLER_ENV.map((n) => JSON.stringify(n)).join(', ')}]`,
      'enabled = true',
      '',
      '[mcp_servers."memda".tools.memda_memory_status]',
      'approval_mode = "approve"',
      '',
    ].join('\n'));

    const results = await injectMcpConfigs(3457, testHome, { transport: 'http' });
    assert.equal(results.find((r) => r.tool === 'Codex').action, 'updated');

    const text = fs.readFileSync(codexPath, 'utf8');
    const own = parseClientConfig(text, { format: 'toml' }).valueAt(['mcp_servers', 'memda']);
    assert.equal(own.url, memdaMcpUrl(3457), 'the transport is converted');
    assert.equal(own.enabled, true, 'enabled stays a member of the OWN entry');
    assert.equal(own.command, undefined, 'no stdio leftovers');
    assert.equal(own.tools.memda_memory_status.approval_mode, 'approve', 'the sub-table survives intact');
    assert.match(text, /\[mcp_servers\."memda"\.tools\.memda_memory_status\]/, 'its header is preserved');
    assert.ok(
      text.indexOf('enabled = true') < text.indexOf('[mcp_servers."memda".tools'),
      'the own scalar keys precede the preserved sub-table, so no key is re-parented',
    );

    // …and back to stdio, still intact.
    await injectMcpConfigs(3457, testHome, { transport: 'stdio' });
    const reText = fs.readFileSync(codexPath, 'utf8');
    const reOwn = parseClientConfig(reText, { format: 'toml' }).valueAt(['mcp_servers', 'memda']);
    assert.equal(reOwn.command, memdaMcpStdioConfig().command);
    assert.equal(reOwn.tools.memda_memory_status.approval_mode, 'approve');
  });

  it('a Codex config with the hooks array-of-tables upgrades its stale block and changes no other byte', async () => {
    // The live shape: the Codex hooks construct (arrays of tables — two
    // SessionStart elements, EACH with a nested hooks entry — then [hooks.state]
    // with two quoted per-file trust sub-tables), a stale OWN memda block
    // WITHOUT env_vars, and an unrelated trailing table.
    const staleBlock = [
      '[mcp_servers."memda"]',
      `command = ${JSON.stringify(memdaMcpStdioConfig().command)}`,
      `args = [${JSON.stringify(memdaMcpStdioScript())}]`,
      'enabled = true',
      '',
    ].join('\n');
    const text = [
      'model = "gpt-5"',
      '',
      '[[hooks.SessionStart]]',
      'matcher = "startup|resume|clear|compact"',
      '',
      '[[hooks.SessionStart.hooks]]',
      'type = "command"',
      'command = "/path/to/hook-a"',
      '',
      '[[hooks.SessionStart]]',
      'matcher = "startup"',
      '',
      '[[hooks.SessionStart.hooks]]',
      'type = "command"',
      'command = "/path/to/hook-b"',
      '',
      '[hooks.state]',
      '',
      '[hooks.state."/x/config.toml:session_start:0:0"]',
      'trusted_hash = "sha256:00"',
      '',
      '[hooks.state."/x/config.toml:session_start:1:0"]',
      'trusted_hash = "sha256:00"',
      '',
      staleBlock,
      '[features]',
      'web_search = true',
      '',
    ].join('\n');
    const codexPath = writeCodex(text);

    const before = parseClientConfig(text, { format: 'toml' }).entryRegion(['mcp_servers', 'memda']);
    assert.ok(before, 'the stale block has an exact region before the write');

    const results = await injectMcpConfigs(3457, testHome);
    const codexRow = results.find((r) => r.tool === 'Codex');
    assert.equal(codexRow.action, 'updated');
    assert.equal(codexRow.transport, 'stdio');

    const emitted = fs.readFileSync(codexPath, 'utf8');
    const parsed = parseClientConfig(emitted, { format: 'toml' });
    const own = parsed.valueAt(['mcp_servers', 'memda']);
    assert.deepEqual(own.env_vars, [...STDIO_PROXY_CALLER_ENV], 'the three caller names are now declared');
    assert.equal(own.command, memdaMcpStdioConfig().command);

    // EVERY byte outside the memda block region is identical to the input.
    const after = parsed.entryRegion(['mcp_servers', 'memda']);
    assert.ok(after, 'the rewritten block still has an exact region');
    assert.equal(emitted.slice(0, after.start), text.slice(0, before.start), 'the region prefix is byte-identical');
    assert.equal(emitted.slice(after.end), text.slice(before.end), 'the region suffix is byte-identical');
    // Non-vacuity: the hooks/state construct really is on the preserved side.
    assert.match(emitted.slice(0, after.start), /\[\[hooks\.SessionStart\.hooks\]\]/);
    assert.match(emitted.slice(0, after.start), /\[hooks\.state\."\/x\/config\.toml:session_start:1:0"\]/);
    assert.equal(emitted.slice(after.end), text.slice(before.end));
  });
});
// ---------------------------------------------------------------------------
// Partial-apply truth. `operationCompleted` may only be true when
// EVERY intended business write finished and the failure was teardown after
// them. A genuinely partial application keeps the truthful PARTIAL_APPLY
// message, keeps the writes that did happen (no blind rollback), and must NEVER
// claim completed business work.
// ---------------------------------------------------------------------------

describe('partial apply truth', () => {
  beforeEach(setup);
  afterEach(teardown);

  it('a later target failing after an earlier write reports PARTIAL_APPLY without operationCompleted', async () => {
    // Target 1 (Claude Code User) is writable; target 2 (Cursor) sits in a
    // READ-ONLY directory, so its scratch open fails after target 1 is already
    // written. The failure is genuine late IO, not a planning refusal.
    fs.writeFileSync(path.join(testHome, '.claude.json'), '{}\n');
    const cursorDir = path.join(testHome, '.cursor');
    fs.mkdirSync(cursorDir, { recursive: true });
    fs.writeFileSync(path.join(cursorDir, 'mcp.json'), '{}\n');
    fs.chmodSync(cursorDir, 0o500);

    try {
      await assert.rejects(
        () => injectMcpConfigs(3457, testHome, { transport: 'stdio' }),
        (error) => {
          assert.equal(error.code, 'CLIENT_CONFIG_PARTIAL_APPLY');
          assert.notEqual(error.operationCompleted, true,
            'a partial apply must never claim completed business work');
          assert.match(error.message, /partial write/i);
          return true;
        },
      );
    } finally {
      fs.chmodSync(cursorDir, 0o700);
    }

    // Explicit finite progress, never a blind rollback and never "nothing
    // changed": the earlier target really was written.
    const claude = JSON.parse(fs.readFileSync(path.join(testHome, '.claude.json'), 'utf8'));
    assertMemdaStdioConfig(claude.mcpServers['memda']);
    // …and the refused target keeps its original bytes.
    assert.equal(fs.readFileSync(path.join(cursorDir, 'mcp.json'), 'utf8'), '{}\n');
  });
});

// ---------------------------------------------------------------------------
// The operation-scoped PRIOR-EMITTED ownership proof.
//
// A runtime-version transition (the raw managed Node executable changed, the
// stable script spelling did not) is admitted ONLY against a genuine prior
// `ensure-memda-entry` record for the SAME client/scope/name/selector and the
// SAME PHYSICAL target whose recorded emitted region still equals the current
// bytes — and whose recorded tuple is still the strict own stdio shape. Every
// negative below proves ZERO configuration effect. Fixture HOMEs only: the real
// ~/.claude.json and ~/.memda/* are never read or written.
// ---------------------------------------------------------------------------
describe('own-entry runtime transition proof', () => {
  beforeEach(setup);
  afterEach(teardown);

  const SNAPSHOT_REL = ['.memda', 'live-data', 'mcp-gateway-snapshots'];
  const PRIOR_RAW = '/opt/memda-raw23/bin/node';

  // The operation's LOGICAL path is the canonical one (`context.homeDir` is the
  // lock's realpath'd home), so fixtures must key manifests by the same spelling.
  function canonical(filePath) {
    return path.join(fs.realpathSync(path.dirname(filePath)), path.basename(filePath));
  }

  function physicalOf(filePath) {
    return canonical(filePath);
  }

  function writeSnapshot(homeDir, name, manifest) {
    const dir = path.join(homeDir, ...SNAPSHOT_REL, name);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
    return dir;
  }

  function snapshotNames(homeDir) {
    try { return fs.readdirSync(path.join(homeDir, ...SNAPSHOT_REL)).sort(); } catch { return []; }
  }

  function readNewestManifest(homeDir) {
    const names = snapshotNames(homeDir);
    if (!names.length) return null;
    return JSON.parse(fs.readFileSync(path.join(homeDir, ...SNAPSHOT_REL, names[names.length - 1], 'manifest.json'), 'utf8'));
  }

  function writeClaudeJson(homeDir, entry) {
    const claudePath = path.join(fs.realpathSync(homeDir), '.claude.json');
    fs.writeFileSync(claudePath, `{\n  "mcpServers": { "memda": ${JSON.stringify(entry)} }\n}\n`);
    return claudePath;
  }

  function readOwnEntry(claudePath) {
    return JSON.parse(fs.readFileSync(claudePath, 'utf8')).mcpServers['memda'];
  }

  function priorEntryRow(claudePath) {
    const doc = parseClientConfig(fs.readFileSync(claudePath, 'utf8'), { format: 'json' });
    return {
      client: 'claude',
      scope: 'global',
      name: 'memda',
      selector: ['mcpServers', 'memda'],
      originalPresent: true,
      originalRaw: '"memda": {"type":"stdio"}',
      emittedPresent: true,
      emittedRaw: doc.entryRegion(['mcpServers', 'memda']).raw,
      presence: 'present->present',
    };
  }

  function priorManifest(claudePath) {
    return {
      schemaVersion: 2,
      operation: 'ensure-memda-entry',
      timestamp: 't',
      files: {
        [claudePath]: { path: claudePath, hash: 'h', physicalPath: physicalOf(claudePath) },
      },
      entries: [priorEntryRow(claudePath)],
    };
  }

  function rawEntry(command) {
    return { type: 'stdio', command, args: [memdaMcpStdioScript()] };
  }

  it('a genuine prior ensure record admits the RAW command transition and records new evidence', async () => {
    const claudePath = writeClaudeJson(testHome, rawEntry(PRIOR_RAW));
    writeSnapshot(testHome, '2026-01-01T00-00-00-000Z-prior', priorManifest(claudePath));

    const results = await injectMcpConfigs(3457, testHome, { transport: 'stdio' });
    assert.equal(results.find((r) => r.tool === 'Claude Code User').action, 'updated');

    const entry = readOwnEntry(claudePath);
    assert.equal(entry.command, memdaMcpStdioConfig().command, 'the CURRENT retained RAW command is emitted');
    assert.deepEqual(entry.args, [memdaMcpStdioScript()], 'the stable script spelling is unchanged');
    assert.equal(entry.type, 'stdio');
    assert.equal(Object.keys(entry).length, 3, 'no extra control is added');

    const names = snapshotNames(testHome);
    assert.equal(names.length, 2, 'the transition writes one new snapshot');
    const newest = readNewestManifest(testHome);
    assert.equal(newest.operation, 'ensure-memda-entry');
    assert.equal(newest.files[claudePath].path, claudePath);
    assert.equal(newest.files[claudePath].physicalPath, physicalOf(claudePath));
    assert.equal(newest.entries.length, 1);
    assert.equal(newest.entries[0].client, 'claude');
    assert.equal(newest.entries[0].emittedPresent, true);
  });

  it('after the transition a repeat ensure is a byte/inode no-op', async () => {
    const claudePath = writeClaudeJson(testHome, rawEntry(PRIOR_RAW));
    writeSnapshot(testHome, '2026-01-01T00-00-00-000Z-prior', priorManifest(claudePath));
    await injectMcpConfigs(3457, testHome, { transport: 'stdio' });

    const before = fs.readFileSync(claudePath, 'utf8');
    const beforeStat = fs.statSync(claudePath);
    const snapshotsBefore = snapshotNames(testHome).length;

    const second = await injectMcpConfigs(3457, testHome, { transport: 'stdio' });
    assert.equal(second.find((r) => r.tool === 'Claude Code User').action, 'already_configured');
    assert.equal(fs.readFileSync(claudePath, 'utf8'), before);
    assert.equal(fs.statSync(claudePath).ino, beforeStat.ino, 'a no-op preserves the inode');
    assert.equal(snapshotNames(testHome).length, snapshotsBefore, 'a no-op writes no snapshot');
  });

  it('an unrelated NEWER snapshot never hides the right prior record', async () => {
    const claudePath = writeClaudeJson(testHome, rawEntry(PRIOR_RAW));
    writeSnapshot(testHome, '2026-01-01T00-00-00-000Z-prior', priorManifest(claudePath));
    // A NEWER record for another operation is closed and skipped, never used.
    for (let index = 0; index < 17; index += 1) {
      writeSnapshot(testHome, `2026-02-02T00-00-00-000Z-other-${String(index).padStart(2, '0')}`, {
        schemaVersion: 2, operation: 'gateway-enable', timestamp: 't', files: {}, entries: [],
      });
    }

    const results = await injectMcpConfigs(3457, testHome, { transport: 'stdio' });
    assert.equal(results.find((r) => r.tool === 'Claude Code User').action, 'updated');
    assert.equal(readOwnEntry(claudePath).command, memdaMcpStdioConfig().command);
  });

  it('a Codex TOML own block transitions only with its own prior proof', async () => {
    const codexDir = path.join(fs.realpathSync(testHome), '.codex');
    fs.mkdirSync(codexDir, { recursive: true });
    const codexPath = path.join(codexDir, 'config.toml');
    const block = [
      '[mcp_servers."memda"]',
      `command = ${JSON.stringify(PRIOR_RAW)}`,
      `args = [${JSON.stringify(memdaMcpStdioScript())}]`,
      `env_vars = [${STDIO_PROXY_CALLER_ENV.map((name) => JSON.stringify(name)).join(', ')}]`,
      'enabled = true',
      '',
    ].join('\n');
    fs.writeFileSync(codexPath, block);
    const doc = parseClientConfig(block, { format: 'toml' });
    writeSnapshot(testHome, '2026-01-01T00-00-00-000Z-codex', {
      schemaVersion: 2,
      operation: 'ensure-memda-entry',
      timestamp: 't',
      files: { [codexPath]: { path: codexPath, hash: 'h', physicalPath: physicalOf(codexPath) } },
      entries: [{
        client: 'Codex',
        scope: 'global',
        name: 'memda',
        selector: ['mcp_servers', 'memda'],
        originalPresent: true,
        originalRaw: '',
        emittedPresent: true,
        emittedRaw: doc.entryRegion(['mcp_servers', 'memda']).raw,
        presence: 'present->present',
      }],
    });

    const results = await injectMcpConfigs(3457, testHome);
    assert.equal(results.find((r) => r.tool === 'Codex').action, 'updated');
    const emitted = parseClientConfig(fs.readFileSync(codexPath, 'utf8'), { format: 'toml' });
    assert.equal(emitted.valueAt(['mcp_servers', 'memda']).command, memdaMcpStdioConfig().command);
    assert.deepEqual(emitted.valueAt(['mcp_servers', 'memda']).args, [memdaMcpStdioScript()]);
  });

  it('the SOURCE tuple is unchanged and an arbitrary install root is never accepted', async () => {
    const { resolveRealNode } = require('../lib/real-node');
    const config = memdaMcpStdioConfig();
    assert.equal(config.command, resolveRealNode(), 'an unmanaged source selection keeps resolveRealNode()');
    assert.deepEqual(config.args, [memdaMcpStdioScript()]);

    const otherHome = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-wp9-source-'));
    try {
      const claudePath = writeClaudeJson(otherHome, rawEntry(PRIOR_RAW));
      const before = fs.readFileSync(claudePath, 'utf8');
      // A relative root and a non-installation root are both refused with ONE
      // fixed safe code, before the lock and before any effect.
      for (const root of ['relative/root', otherHome]) {
        await assert.rejects(
          () => injectMcpConfigs(3457, otherHome, { managedInstallRoot: root }),
          (error) => error && error.code === 'CLIENT_CONFIG_OWNERSHIP_LOST',
        );
      }
      assert.equal(fs.readFileSync(claudePath, 'utf8'), before, 'a refused authority writes nothing');
      assert.equal(fs.existsSync(path.join(otherHome, ...SNAPSHOT_REL)), false, 'no snapshot is written');
    } finally {
      fs.rmSync(otherHome, { recursive: true, force: true });
    }
  });

  it('every unproven prior record leaves the bytes untouched', async () => {
    const homes = [];
    // The foreign script must exist: a missing one is a deleted install, which is adopted.
    const otherInstall = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-wp9-other-'));
    homes.push(otherInstall);
    const otherScript = path.join(otherInstall, 'memda-mcp-stdio.js');
    fs.writeFileSync(otherScript, '// live foreign bridge');
    const variants = [
      { name: 'a legacy row with no physical binding', mutate: (m, p) => { delete m.files[p].physicalPath; } },
      { name: 'a row bound to another physical target', mutate: (m, p) => { m.files[p].physicalPath = `${p}.other`; } },
      { name: 'a history row for another logical path', mutate: (m, p) => { m.files[`${p}.other`] = m.files[p]; delete m.files[p]; } },
      { name: 'a different client', mutate: (m) => { m.entries[0].client = 'cursor'; } },
      { name: 'a different scope', mutate: (m) => { m.entries[0].scope = 'project:/repo'; } },
      { name: 'a different selector', mutate: (m) => { m.entries[0].selector = ['mcpServers', 'other']; } },
      // A bare whitespace difference is no longer a mismatch (a client that merely re-serialised
      // the entry is still our emitted state), so this negative now mutates the record SEMANTICALLY: the
      // recorded command differs from the live one, so the proof must fail.
      { name: 'a semantically different recorded region', mutate: (m) => { m.entries[0].emittedRaw = m.entries[0].emittedRaw.replace(JSON.stringify(PRIOR_RAW), JSON.stringify('/opt/foreign/bin/node')); } },
      { name: 'a gateway-enable record', mutate: (m) => { m.operation = 'gateway-enable'; } },
      { name: 'no history at all', omitHistory: true },
      // The no-record refusal of this shape; its accepted counterpart is in packages/agent/tests/mcp-own-script-transition.test.js.
      { name: 'another script argument in the entry, with no record', omitHistory: true, entry: { type: 'stdio', command: PRIOR_RAW, args: [otherScript] } },
      { name: 'an extra control in the entry', entry: { type: 'stdio', command: PRIOR_RAW, args: [memdaMcpStdioScript()], env: { A: '1' } } },
    ];
    try {
      for (const variant of variants) {
        const home = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-wp9-history-'));
        homes.push(home);
        const claudePath = writeClaudeJson(home, variant.entry || rawEntry(PRIOR_RAW));
        const before = fs.readFileSync(claudePath, 'utf8');
        if (!variant.omitHistory) {
          const manifest = priorManifest(claudePath);
          // Only a row that DECLARES a mutation is mutated: the entry-only row that still carries a
          // record (an extra control) carries no `mutate`, and it must still reach the real
          // ensure/refusal/byte assertions below instead of failing in the fixture.
          if (typeof variant.mutate === 'function') variant.mutate(manifest, claudePath);
          writeSnapshot(home, '2026-01-01T00-00-00-000Z-prior', manifest);
        }

        await assert.rejects(
          () => injectMcpConfigs(3457, home),
          (error) => error && error.code === 'CLIENT_CONFIG_CONFLICT',
          variant.name,
        );
        assert.equal(fs.readFileSync(claudePath, 'utf8'), before, `${variant.name}: zero configuration effect`);
        assert.equal(
          snapshotNames(home).length,
          variant.omitHistory ? 0 : 1,
          `${variant.name}: no snapshot is fabricated`,
        );
      }
    } finally {
      for (const home of homes) {
        try { fs.rmSync(home, { recursive: true, force: true }); } catch { /* expected: best-effort cleanup */ }
      }
    }
  });
});

// ---------------------------------------------------------------------------
// The fully QUALIFIED FLAT public profile through the REAL integration compose/ensure
// path -- the payload shape the existing cloud container deployment already ships.
//
// The integration module is loaded with ONE test-only module mapping: its `./mcp-own-authority`
// resolves to a VM-loaded copy of the SAME production source whose canonical managed-runtime reader is
// a TEST seam (an admitted fake PUBLIC context -- an honest test seam, NEVER a production proof waiver
// and NEVER a qualification claim; ROOT's own Node-24/Node-25/copy-payload/container runs carry the
// real qualification). The `packages/shared/release-filesystem.js` reader is the REAL module (a flat payload
// never consults it; a root carrying an installer control must under the real ownership law).
//
// The payload itself is a REAL temporary filesystem layout, so the flat ABSENCE proof and the
// non-link parent/leaf law run for real.
// ---------------------------------------------------------------------------
const vm = require('node:vm');

const OWN_AUTHORITY_PATH = require.resolve('../lib/mcp-own-authority');
const INTEGRATION_PATH = require.resolve('../lib/mcp-integration');
const FLAT_RAW_NODE = '/opt/memda-raw24/bin/node';

// The app directory INSIDE the code root, derived exactly as the production source derives it
// (`ownSlotEntryDir` in `lib/mcp-own-authority.js`): the tools tree keeps the agent at `memda`, the
// OSS export at `packages/agent`. A FLAT public payload is laid out under THIS directory, so the
// SAME production source finds its `bin/<stdio script>` leaf in either tree. Never a literal
// directory name -- a literal is true in one tree and stale in the other.
const FLAT_CODE_ROOT = path.resolve(__dirname, '..', '..', '..');
const FLAT_APP_DIR = path.relative(FLAT_CODE_ROOT, path.resolve(__dirname, '..'));

// The FIXED installer-control vocabulary whose ABSENCE qualifies the flat profile.
const FLAT_CONTROL_NAMES = [
  '.state', 'releases', '.staging', 'receipts', 'current', 'previous', '.update-lease.json',
  'update-failed.json',
];

function loadOwnAuthorityModule(seams) {
  const source = fs.readFileSync(OWN_AUTHORITY_PATH, 'utf8');
  const context = {
    require: (id) => {
      if (id === 'node:fs') return fs;
      if (id === 'node:path') return path;
      // The source NAMES its two cross-package seams relatively (`../../shared/x.js`), and the OSS
      // export (its routing registry) rewrites those specifiers to the shared workspace's
      // package name (`@memda/shared/x.js`). Match on the module the specifier names, not one
      // spelling, so the SAME production source loads in tools and in the export.
      if (/(?:^|\/)managed-runtime\.js$/.test(id)) return seams.managedRuntime;
      if (/(?:^|\/)release-filesystem\.js$/.test(id)) return require('@memda/shared/release-filesystem.js');
      throw new Error('unexpected require in the own authority module');
    },
    module: { exports: {} },
    __filename: OWN_AUTHORITY_PATH,
    __dirname: path.dirname(OWN_AUTHORITY_PATH),
  };
  vm.runInNewContext(source, context, { filename: OWN_AUTHORITY_PATH });
  return context.module.exports;
}

// The test-only require mapping for ONE fresh `mcp-integration` instance. The module cache is restored
// in a finally, so no other test in this file (or in the process) ever observes the mapping.
function loadIntegrationWithSeams(seams) {
  const savedAuthority = require.cache[OWN_AUTHORITY_PATH];
  const savedIntegration = require.cache[INTEGRATION_PATH];
  require.cache[OWN_AUTHORITY_PATH] = {
    id: OWN_AUTHORITY_PATH,
    filename: OWN_AUTHORITY_PATH,
    loaded: true,
    exports: loadOwnAuthorityModule(seams),
    children: [],
    paths: [],
  };
  try {
    delete require.cache[INTEGRATION_PATH];
    return require('../lib/mcp-integration');
  } finally {
    if (savedAuthority) require.cache[OWN_AUTHORITY_PATH] = savedAuthority;
    else delete require.cache[OWN_AUTHORITY_PATH];
    if (savedIntegration) require.cache[INTEGRATION_PATH] = savedIntegration;
    else delete require.cache[INTEGRATION_PATH];
  }
}

// A TEST seam for the canonical managed-runtime reader: it admits a real temporary FLAT payload as its
// own PUBLIC role. The ten-field/npm-runner validation, the fresh probe and the raw hashing stay the
// shared owner's.
function flatReaderSeam({ command = FLAT_RAW_NODE } = {}) {
  return {
    readExpectedManagedRuntimeContext(codeRoot) {
      if (typeof codeRoot !== 'string' || !path.isAbsolute(codeRoot)) throw new Error('code root');
      const physical = fs.realpathSync(codeRoot);
      const manifest = JSON.parse(fs.readFileSync(path.join(physical, 'package.json'), 'utf8'));
      const receipt = manifest.memdaInstallReceipt;
      if (!receipt || !Object.prototype.hasOwnProperty.call(receipt, 'buildRuntime')) {
        throw new Error('managed public runtime has no captured install receipt');
      }
      return {
        schemaVersion: 1,
        role: 'public',
        codeRoot: physical,
        capture: { schemaVersion: 1, selectedPath: command, execPath: command, selectionSha256: 'd'.repeat(64) },
        npmRunner: null,
      };
    },
    async verifyManagedRuntimeContextAsync(context) {
      return { schemaVersion: 1, role: context.role };
    },
    assertContextSelection() {
      return true;
    },
  };
}

// A REAL temporary FLAT public payload: no installer control at the root, real non-link app/`bin`
// directories and its own declared public role + modern receipt metadata.
function writeFlatPayload(root, { command = FLAT_RAW_NODE } = {}) {
  const binDir = path.join(root, FLAT_APP_DIR, 'bin');
  fs.mkdirSync(binDir, { recursive: true });
  fs.writeFileSync(path.join(binDir, 'memda-mcp-stdio.js'), '// flat payload\n');
  fs.writeFileSync(path.join(root, 'package.json'), `${JSON.stringify({
    name: 'memda',
    version: '0.0.0',
    memdaRuntime: { schemaVersion: 1, role: 'public', policySha256: 'c'.repeat(64) },
    memdaInstallReceipt: { buildRuntime: { available: true, selectedPath: command, execPath: command } },
  }, null, 2)}\n`);
  return root;
}

describe('flat public deployment profile', () => {
  beforeEach(setup);
  afterEach(teardown);

  it('the generator and the real ensure emit the flat managed tuple', async () => {
    const flatRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-wp9-flat-'));
    try {
      writeFlatPayload(flatRoot);
      const real = fs.realpathSync(flatRoot);
      const script = path.join(real, FLAT_APP_DIR, 'bin', 'memda-mcp-stdio.js');
      fs.writeFileSync(path.join(testHome, '.claude.json'), JSON.stringify({ mcpServers: {} }));

      const integration = loadIntegrationWithSeams({ managedRuntime: flatReaderSeam() });
      // The SYNC generator reads the same own DATA tuple: no probe, no health claim.
      assert.deepEqual(
        integration.memdaMcpStdioConfig({ managedInstallRoot: flatRoot }),
        { type: 'stdio', command: FLAT_RAW_NODE, args: [script] },
      );

      const results = await integration.injectMcpConfigs(3457, testHome, {
        managedInstallRoot: flatRoot,
        includeAgentInstructions: false,
        includeProjectConfigs: false,
      });
      assert.equal(results.find((r) => r.tool === 'Claude Code User').action, 'added');

      const entry = JSON.parse(fs.readFileSync(path.join(testHome, '.claude.json'), 'utf8')).mcpServers['memda'];
      assert.equal(entry.type, 'stdio');
      assert.equal(entry.command, FLAT_RAW_NODE, 'the retained RAW receipt executable is emitted');
      assert.deepEqual(entry.args, [script], 'the exact flat physical script spelling is emitted');
      assert.equal(Object.keys(entry).length, 3, 'no extra control is added');
    } finally {
      fs.rmSync(flatRoot, { recursive: true, force: true });
    }
  });

  it('a caller-named script that is not the exact flat spelling refuses with zero effect', async () => {
    const flatRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-wp9-flat-alias-'));
    try {
      writeFlatPayload(flatRoot);
      const claudePath = path.join(testHome, '.claude.json');
      fs.writeFileSync(claudePath, JSON.stringify({ mcpServers: {} }));
      const before = fs.readFileSync(claudePath, 'utf8');
      const integration = loadIntegrationWithSeams({ managedRuntime: flatReaderSeam() });
      await assert.rejects(
        () => integration.injectMcpConfigs(3457, testHome, {
          managedInstallRoot: flatRoot,
          stdioScript: path.join(fs.realpathSync(flatRoot), FLAT_APP_DIR, 'bin', 'other.js'),
          includeAgentInstructions: false,
          includeProjectConfigs: false,
        }),
        (error) => error && error.code === 'CLIENT_CONFIG_OWNERSHIP_LOST',
      );
      assert.equal(fs.readFileSync(claudePath, 'utf8'), before, 'a refused authority writes nothing');
    } finally {
      fs.rmSync(flatRoot, { recursive: true, force: true });
    }
  });

  it('an UNQUALIFIED flat payload refuses before the mutex, with zero configuration effect', async () => {
    const flatRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-wp9-flat-bare-'));
    try {
      // The flat SHAPE is perfect, but the root carries no modern captured receipt: the canonical
      // reader refuses it, so no layout is ever considered and nothing is downgraded.
      fs.mkdirSync(path.join(flatRoot, FLAT_APP_DIR, 'bin'), { recursive: true });
      fs.writeFileSync(path.join(flatRoot, FLAT_APP_DIR, 'bin', 'memda-mcp-stdio.js'), '// bare\n');
      const claudePath = path.join(testHome, '.claude.json');
      fs.writeFileSync(claudePath, JSON.stringify({ mcpServers: {} }));
      const before = fs.readFileSync(claudePath, 'utf8');

      const integration = loadIntegrationWithSeams({
        managedRuntime: {
          readExpectedManagedRuntimeContext() {
            throw new Error('managed public runtime has no captured install receipt');
          },
          async verifyManagedRuntimeContextAsync() { return null; },
          assertContextSelection() { return true; },
        },
      });
      await assert.rejects(
        () => integration.injectMcpConfigs(3457, testHome, {
          managedInstallRoot: flatRoot,
          includeAgentInstructions: false,
          includeProjectConfigs: false,
        }),
        (error) => error && error.code === 'CLIENT_CONFIG_OWNERSHIP_LOST',
      );
      assert.equal(fs.readFileSync(claudePath, 'utf8'), before, 'an unqualified flat payload writes nothing');
      assert.equal(fs.existsSync(path.join(testHome, '.memda', 'live-data', 'mcp-gateway-snapshots')), false);
    } finally {
      fs.rmSync(flatRoot, { recursive: true, force: true });
    }
  });

  it('a flat root carrying ANY installer control is refused by the REAL ownership law', async () => {
    for (const control of FLAT_CONTROL_NAMES) {
      const flatRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-wp9-flat-control-'));
      try {
        writeFlatPayload(flatRoot);
        fs.mkdirSync(path.join(flatRoot, control), { recursive: true });
        const claudePath = path.join(testHome, '.claude.json');
        fs.writeFileSync(claudePath, JSON.stringify({ mcpServers: {} }));
        const before = fs.readFileSync(claudePath, 'utf8');

        const integration = loadIntegrationWithSeams({ managedRuntime: flatReaderSeam() });
        await assert.rejects(
          () => integration.injectMcpConfigs(3457, testHome, {
            managedInstallRoot: flatRoot,
            includeAgentInstructions: false,
            includeProjectConfigs: false,
          }),
          (error) => error && error.code === 'CLIENT_CONFIG_OWNERSHIP_LOST',
          `${control}: a present installer control refuses and never falls back to source`,
        );
        assert.equal(fs.readFileSync(claudePath, 'utf8'), before, `${control}: zero configuration effect`);
      } finally {
        fs.rmSync(flatRoot, { recursive: true, force: true });
      }
    }
  });
});

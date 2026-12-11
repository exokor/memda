'use strict';

// Two port-and-remediation concerns:
//   - the OAuth-PROXY port must default to 3459 everywhere it defaults at all — :3458
//     belongs to the shared MCP gateway (packages/agent/lib/mcp-gateway-*, server.js:_mcpGatewayPort,
//     codex-launch-health.js:mcpGatewayPortForProbe). A grep-gate pins this so a future PR
//     can't silently reintroduce a 3458 default into an oauth-proxy defaulting site.
//   - an auto-disabled re-auth-class MCP failure (oauth_token_refresh_failed /
//     not_logged_in / auth_failed) needs a remediation string a user can act on, not just a
//     silent skip. remediationForFailure() is the single pure source of that copy; this file
//     pins its table AND pins that the same transform server.js applies to
//     mcpReport.disabled (attach `remediation` per entry) actually produces it end to end from
//     a recorded failure.

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
// A source read built from a path goes through the logical-source reader;
// an unsplit file still reads as the plain file.
const readRepoSource = (absPath) => require('../tests/helpers/source-slice').readLogicalSource(
  path.relative(path.resolve(__dirname, '..', '..', '..'), absPath).split(path.sep).join('/'));
const test = require('node:test');

const health = require('../lib/codex-launch-health');

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-mcp-auth-remediation-'));
}

// ── remediationForFailure table ──────────────────────────────────────────
test('remediationForFailure: re-auth classes get an actionable codex mcp login message', () => {
  for (const reason of ['oauth_token_refresh_failed', 'not_logged_in', 'auth_failed']) {
    const message = health.remediationForFailure(reason, 'slack');
    assert.equal(typeof message, 'string');
    assert.match(message, /codex mcp login slack/);
    assert.match(message, /new turn/);
  }
});

test('remediationForFailure: non-actionable classes return null', () => {
  assert.equal(health.remediationForFailure('missing_env', 'slack'), null);
  assert.equal(health.remediationForFailure('startup_failed', 'slack'), null);
  assert.equal(health.remediationForFailure('unknown_reason', 'slack'), null);
  assert.equal(health.remediationForFailure('', 'slack'), null);
});

test('remediationForFailure: falls back to a placeholder server name when none is given', () => {
  const message = health.remediationForFailure('auth_failed');
  assert.match(message, /codex mcp login <server>/);
});

// ── payload wiring pin: recorded failure -> disabled entry -> remediation ──
test('a recorded oauth_token_refresh_failed produces a disabled entry with remediation attached (server.js seam mirror)', () => {
  const dir = makeTempDir();
  const codexDir = path.join(dir, '.codex');
  fs.mkdirSync(codexDir, { recursive: true });
  fs.writeFileSync(path.join(codexDir, 'config.toml'), `
[mcp_servers."metrics-mcp"]
url = "https://example.test/mcp"
`, 'utf8');

  const settings = {};
  const dbModule = {
    getSetting(key, fallback) { return Object.prototype.hasOwnProperty.call(settings, key) ? settings[key] : fallback; },
    setSetting(key, value) { settings[key] = value; },
  };

  const fakeApiKey = `sk-${'test-redacted-secret-1234567890'}`;
  health.recordCodexMcpFailuresFromOutput(
    `MCP client for \`metrics-mcp\` failed to start: OAuth token refresh failed: Bearer ${fakeApiKey} Token request failed.`,
    { dbModule, now: 1000 },
  );

  const learned = health.applyLearnedMcpFailureOverrides(['resume', 'thread-id'], {
    codexHome: codexDir,
    dbModule,
    now: 2000,
  });
  assert.deepEqual(learned.disabled.map((item) => item.server), ['metrics-mcp']);
  assert.equal(learned.disabled[0].reason, 'oauth_token_refresh_failed');

  // This is exactly the seam server.js's codex-launch branch calls (createAgentType === 'codex')
  // to turn launchHealth.mcpReport.disabled into the toast/session-diagnostic payload.
  const described = health.describeDisabledMcpServers(learned.disabled);

  assert.equal(described.disabled.length, 1);
  assert.equal(described.actionable.length, 1);
  assert.ok(described.disabled[0].remediation);
  assert.match(described.disabled[0].remediation, /codex mcp login metrics-mcp/);
  assert.match(described.message, /Skipped stale Codex MCP server for this launch: metrics-mcp/);
});

test('a recorded missing_env / startup_failed disable carries remediation: null (no user action)', () => {
  const dir = makeTempDir();
  const codexDir = path.join(dir, '.codex');
  fs.mkdirSync(codexDir, { recursive: true });
  fs.writeFileSync(path.join(codexDir, 'config.toml'), `
[mcp_servers.memda-remote]
url = "https://example.test/mcp"
`, 'utf8');

  const settings = {};
  const dbModule = {
    getSetting(key, fallback) { return Object.prototype.hasOwnProperty.call(settings, key) ? settings[key] : fallback; },
    setSetting(key, value) { settings[key] = value; },
  };

  health.recordCodexMcpFailuresFromOutput(
    'MCP client for `memda-remote` failed to start: connection closed.',
    { dbModule, now: 1000 },
  );

  const learned = health.applyLearnedMcpFailureOverrides([], {
    codexHome: codexDir,
    dbModule,
    now: 2000,
  });
  assert.equal(learned.disabled.length, 1);
  assert.equal(learned.disabled[0].reason, 'startup_failed');
  const described = health.describeDisabledMcpServers(learned.disabled);
  assert.equal(described.disabled[0].remediation, null);
  assert.equal(described.actionable.length, 0);
  assert.match(described.message, /Skipped stale Codex MCP server for this launch: memda-remote/);
});

// ── ingestion-seam dedup warn line ───────────────────────────────────────
test('recordCodexMcpFailuresFromOutput warns once per server per process for oauth_token_refresh_failed', () => {
  health._internals._resetCodexLaunchHealthState();
  const settings = {};
  const dbModule = {
    getSetting(key, fallback) { return Object.prototype.hasOwnProperty.call(settings, key) ? settings[key] : fallback; },
    setSetting(key, value) { settings[key] = value; },
  };
  const originalWarn = console.warn;
  const warnLines = [];
  console.warn = (...args) => { warnLines.push(args.join(' ')); };
  try {
    const body = 'MCP client for `sigma` failed to start: OAuth token refresh failed: Token request failed.';
    health.recordCodexMcpFailuresFromOutput(body, { dbModule, now: 1000 });
    health.recordCodexMcpFailuresFromOutput(body, { dbModule, now: 1500 });
    health.recordCodexMcpFailuresFromOutput(body, { dbModule, now: 2000 });
  } finally {
    console.warn = originalWarn;
  }
  const reauthLines = warnLines.filter((line) => line.includes('[codex-mcp] sigma needs re-auth'));
  assert.equal(reauthLines.length, 1);
  assert.match(reauthLines[0], /codex mcp login sigma/);
});

// ── port-default grep gate ──────────────────────────────────────────
// Every site whose default OAUTH_PROXY_PORT literal we own must say 3459, never 3458 — 3458
// is reserved for the shared MCP gateway (MEMDA_MCP_GATEWAY_PORT defaults, packages/agent/lib/mcp-gateway-*).
// This does not assert on the gateway-owning sites at all (server.js:_mcpGatewayPort,
// codex-launch-health.js:mcpGatewayPortForProbe, packages/agent/lib/mcp-gateway-*) — those correctly
// keep defaulting to 3458 and are out of scope for this gate.
test('port-default grep gate: no oauth-proxy defaulting site still says 3458', () => {
  const repoRoot = path.resolve(__dirname, '..', '..', '..');
  const sites = [
    path.join(repoRoot, 'packages', 'ctm', 'lib', 'oauth-proxy-supervisor.js'),
    path.join(repoRoot, 'packages', 'ctm', 'oauth-proxy.js'),
    path.join(repoRoot, 'packages', 'agent', 'llm', 'client.js'),
    path.join(repoRoot, 'packages', 'agent', 'llm', 'coding-availability.js'),
  ];
  for (const filePath of sites) {
    const text = readRepoSource(filePath);
    assert.ok(!text.includes('3458'), `${filePath} must not reference the gateway port 3458`);
    assert.ok(text.includes('3459'), `${filePath} must default OAUTH_PROXY_PORT to 3459`);
  }
  // background-llm.js no longer reads OAUTH_PROXY_PORT at all after the
  // memory-usage merge's refactor — it only needs the negative
  // half of the gate: never re-grow a 3458 default.
  // packages/agent/chat.js likewise no longer reads OAUTH_PROXY_PORT (it dropped its 3459 default).
  const chat = fs.readFileSync(path.join(repoRoot, 'packages', 'agent', 'chat.js'), 'utf8');
  assert.ok(!chat.includes('3458'), 'chat.js must not reference the gateway port 3458');
  const backgroundLlm = fs.readFileSync(path.join(repoRoot, 'packages', 'ctm', 'lib', 'background-llm.js'), 'utf8');
  assert.ok(!backgroundLlm.includes('3458'), 'background-llm.js must not reference the gateway port 3458');
});

// The port-gate fix extends this
// gate: the new lib/model-proxy/*.js files never dial an upstream via a
// hardcoded 3458 (the MCP gateway port) or 3459 (their own proxy's listen
// port — routes are always reached through route.baseUrl, passed in from the
// admin push, never hardcoded). Nothing in this set is a "dialer" of a fixed
// oauth-proxy port at all (that's oauth-proxy.js itself, already covered
// above) — this is the negative half only, so a future PR can't silently
// hardcode either reserved port into the translator/route-table modules.
test('port-default grep gate: new model-proxy modules never hardcode 3458 or 3459', () => {
  const repoRoot = path.resolve(__dirname, '..', '..', '..');
  const modelProxyFiles = [
    'routes.js',
    'tokens.js',
    'anthropic-face.js',
    'responses-face.js',
    'chat-upstream.js',
    'upstream-http.js', // new shared http(s).request dialer
  ].map((f) => path.join(repoRoot, 'packages', 'ctm', 'lib', 'model-proxy', f));
  for (const filePath of modelProxyFiles) {
    const text = fs.readFileSync(filePath, 'utf8');
    assert.ok(!text.includes('3458'), `${filePath} must not reference the gateway port 3458`);
    assert.ok(!text.includes('3459'), `${filePath} must not hardcode the oauth-proxy port 3459 (routes carry their own baseUrl)`);
  }
});

test('gateway defaults remain 3458 after client helper extraction', () => {
  const { resolvePort } = require('@memda/agent/lib/mcp-gateway-client');
  assert.equal(resolvePort({}), 3458);
  assert.equal(resolvePort({ MEMDA_MCP_GATEWAY_PORT: 'invalid' }), 3458);
  assert.equal(resolvePort({ MEMDA_MCP_GATEWAY_PORT: '4567' }), 4567);
  const repoRoot = path.resolve(__dirname, '..', '..', '..');
  const gatewaySites = [
    path.join(repoRoot, 'packages', 'ctm', 'server.js'),
    path.join(repoRoot, 'packages', 'ctm', 'lib', 'codex-launch-health.js'),
    path.join(repoRoot, 'packages', 'agent', 'lib', 'mcp-gateway-env.js'), // resolvePort's default (moved here from mcp-gateway-client.js)
    path.join(repoRoot, 'packages', 'agent', 'lib', 'mcp-gateway-migrate.js'),
  ];
  for (const filePath of gatewaySites) {
    const text = readRepoSource(filePath);
    assert.ok(text.includes('3458'), `${filePath} should still reference the gateway default 3458`);
  }
});

'use strict';

// End-to-end replay — "first activation serves
// tool calls with zero gateway restarts". Drives the REAL sequence
// packages/agent/server.js uses on boot: _startGatewayWithMigration({ migrate,
// startClient, warn }) with migrate = bootAutoMigrate (the real
// discovery + config-write) and startClient = a REAL McpGatewayClient
// forking the REAL workers/mcp-gateway-process.js worker.
//
// Test-only. No product code is touched. The ONE port this file needs (the
// gateway worker's) comes from the broker-aware
// tests/helpers/reserved-ports.js pickPortNumber(): it must be known to the
// config/env BEFORE the worker child binds it, so a leased number
// (CTM_TEST_RESERVED_PORTS — this file only ever runs through
// tests/run-hermetic.js) is used with no bind at all, and the
// bind-and-immediately-close fallback exists only for a direct invocation.
// Either way it is a routed/ephemeral number, never
// 3456/3457/3458. HOME is always a fresh, canonicalized fs.mkdtemp fixture
// dir; the real ~/.claude.json, ~/.codex/config.toml, and ~/.memda/* are
// never read or written.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');

delete process.env.CTM_PROCESS_ROLE;

const { _startGatewayWithMigration } = require('../server');
const { bootAutoMigrate } = require('../lib/mcp-gateway-migrate');
const { McpGatewayClient } = require('../lib/mcp-gateway-client');
const { pickPortNumber } = require('../tests/helpers/reserved-ports');
const { waitFor } = require('../../../tools/wait-for');

const ECHO_SERVER = path.join(__dirname, '..', 'tests', 'fixtures', 'mcp-downstream-echo-server.js');

// The TWO args this file distinguishes: the one migrate carried out of the
// admitted client-config tuple into ~/.memda/mcp-gateway.json, and the one the
// reload swaps in before the first real tool call. The downstream child is
// LAZY (spawned by that first call), so the argv it reports is what proves
// which config the actually-serving child ran with.
const BEFORE_RELOAD_ARG = '--fixture-before-reload';
const AFTER_RELOAD_ARG = '--fixture-after-reload';

// Canonicalized (realpath) scratch HOME. The admitted absolute cwd is
// forwarded to the downstream stdio child, and a process's own
// process.cwd() is always the RESOLVED path — on macOS os.tmpdir() itself is
// a symlink (/var/folders/... -> /private/var/folders/...), so an
// uncanonicalized fixture value could never be compared against the child's
// real cwd.
function tmpHome() {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'memda-deploy-e2e-')));
}

function writeClaudeJson(homeDir, obj) {
  fs.writeFileSync(path.join(homeDir, '.claude.json'), JSON.stringify(obj, null, 2) + '\n');
}

function readClaudeJson(homeDir) {
  return JSON.parse(fs.readFileSync(path.join(homeDir, '.claude.json'), 'utf8'));
}

function gatewayConfigPath(homeDir) {
  return path.join(homeDir, '.memda', 'mcp-gateway.json');
}

function readGatewayConfigFile(homeDir) {
  return JSON.parse(fs.readFileSync(gatewayConfigPath(homeDir), 'utf8'));
}

// Atomic rewrite — write-tmp-then-rename, the same mechanics
// atomicWriteFileSync (packages/agent/lib/client-config-lock.js) uses in production,
// which is what a real fs.watch-driven reload needs to observe (see
// tests/mcp-gateway-config-reload.test.js).
function atomicRewriteConfig(configPath, config) {
  const tmpPath = `${configPath}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmpPath, JSON.stringify(config, null, 2));
  fs.renameSync(tmpPath, configPath);
}

function httpPostJson(port, requestPath, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify(body);
    const req = http.request({
      host: '127.0.0.1',
      port,
      path: requestPath,
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'content-length': Buffer.byteLength(payload),
        ...headers,
      },
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end(payload);
  });
}

function httpGetJson(port, requestPath) {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port, path: requestPath }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        try { resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) }); }
        catch (err) { reject(err); }
      });
    });
    req.on('error', reject);
  });
}

async function initSession(port, serverName) {
  const initResponse = await httpPostJson(port, `/mcp/${serverName}`, {
    jsonrpc: '2.0', id: 1, method: 'initialize',
    params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'deploy-e2e-test', version: '1.0.0' } },
  });
  assert.equal(initResponse.status, 200, `initialize against /mcp/${serverName} must 200`);
  const sessionId = initResponse.headers['mcp-session-id'];
  assert.ok(sessionId, 'must mint a session id');
  return sessionId;
}

function callEcho(port, serverName, sessionId, value) {
  return httpPostJson(port, `/mcp/${serverName}`, {
    jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'echo', arguments: { value } },
  }, { 'mcp-session-id': sessionId, 'mcp-protocol-version': '2025-11-25' });
}

// The worker speaks the SDK's Streamable-HTTP framing, which is an SSE body
// (`event: message` + one `data: {...}` frame) unless a JSON response was
// explicitly requested — accept either shape rather than pinning the framing,
// and fail loudly with the raw body when neither parses.
function parseJsonRpcBody(body) {
  const text = String(body);
  try {
    return JSON.parse(text);
  } catch {
    const dataLines = text.split(/\r?\n/).filter((line) => line.startsWith('data:'));
    assert.ok(dataLines.length > 0, `no JSON-RPC payload found in response body: ${text}`);
    return JSON.parse(dataLines[dataLines.length - 1].slice('data:'.length).trim());
  }
}

// The controlled execution facts the echo fixture reports (its own pid, the
// call arguments, and its real cwd/argv) — the only way this file can prove
// WHICH config the serving child was spawned with.
function echoFacts(body) {
  const rpc = parseJsonRpcBody(body);
  assert.ok(
    rpc.result && Array.isArray(rpc.result.content) && rpc.result.content[0],
    `tools/call must return content: ${body}`,
  );
  return JSON.parse(rpc.result.content[0].text);
}

test('first activation serves tool calls with zero gateway restarts', async (t) => {
  const homeDir = tmpHome();
  const locksDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-deploy-e2e-locks-'));
  const port = await pickPortNumber();
  const configPath = gatewayConfigPath(homeDir);

  // 1. Fixture HOME with a MANAGED stdio server entry — context7, in its
  // ONE supported explicit tuple shape: an absolute command, literal string
  // args, an explicit absolute cwd and a literal string env map
  // (lib/mcp-client-config.js admitThirdPartyMigrationTuple requires the
  // command AND cwd to be absolute literals, never PATH-resolves, and refuses
  // the whole plan for a field outside {type,command,args,env,cwd}). The
  // command is THIS test's own node binary and the args point at the local
  // echo fixture — no npx, no external server, no network install. Those args
  // are never actually run: the downstream is lazy and step 3c swaps them
  // before any tool call exists.
  writeClaudeJson(homeDir, {
    mcpServers: {
      context7: {
        command: process.execPath,
        args: [ECHO_SERVER, BEFORE_RELOAD_ARG],
        cwd: homeDir,
        env: {},
      },
    },
  });

  // withClientConfigLock reads process.env.MEMDA_LOCKS_DIR directly
  // (not an injectable param) — point it at a fixture dir for the duration
  // of this test only; the real ~/.memda/locks must never be touched.
  const prevLocksDir = process.env.MEMDA_LOCKS_DIR;
  process.env.MEMDA_LOCKS_DIR = locksDir;

  let client = null;
  t.after(async () => {
    if (client) await client.stop();
    if (prevLocksDir === undefined) delete process.env.MEMDA_LOCKS_DIR;
    else process.env.MEMDA_LOCKS_DIR = prevLocksDir;
    fs.rmSync(homeDir, { recursive: true, force: true });
    fs.rmSync(locksDir, { recursive: true, force: true });
  });

  client = new McpGatewayClient({
    configPath,
    env: {
      ...process.env,
      MEMDA_MCP_GATEWAY_PORT: String(port),
      MEMDA_LOCKS_DIR: locksDir,
    },
  });

  const warnings = [];
  const migrate = () => bootAutoMigrate({ homeDir, port, isPrimary: true });
  const startClient = () => client.start();
  const warn = (msg) => warnings.push(msg);

  // 2. Run the REAL sequence server.js uses: migrate to completion BEFORE
  // the gateway client ever starts.
  await _startGatewayWithMigration({ migrate, startClient, warn });

  assert.deepEqual(warnings, [], `no warnings expected on the happy path, got: ${JSON.stringify(warnings)}`);
  assert.equal(client.state.running, true, 'gateway must be running after the migrate-then-start seam');
  const bootPid = client.state.pid;
  assert.ok(bootPid, 'worker must have a pid');
  assert.equal(client.state.restarts, 0, 'zero-restart: the client must never have needed to restart the worker');

  // 3a. mcp-gateway.json already exists BEFORE the worker started (written
  // by migrate, before the worker starts) — the worker's own /_status must report
  // configMissing:false and the managed server present, state cold (never
  // spawned — the lazy downstream manager only spawns on a real call).
  assert.ok(fs.existsSync(configPath), 'mcp-gateway.json must exist (written by migrate before the worker ever boots)');
  const writtenConfig = readGatewayConfigFile(homeDir);
  assert.ok(writtenConfig.servers.context7, 'gateway config must include the migrated context7 entry');
  assert.deepEqual(
    writtenConfig.servers.context7.args,
    [ECHO_SERVER, BEFORE_RELOAD_ARG],
    'migrate must carry the admitted tuple args into the gateway config verbatim',
  );
  assert.equal(writtenConfig.servers.context7.command, process.execPath);
  assert.equal(
    writtenConfig.servers.context7.cwd,
    homeDir,
    'the admitted absolute cwd must be forwarded into the gateway tuple',
  );

  const statusAfterBoot = await client.fetchStatus();
  assert.ok(statusAfterBoot, 'worker /_status must be reachable');
  assert.equal(statusAfterBoot.configMissing, false);
  assert.equal(statusAfterBoot.configError, null);
  assert.ok('context7' in statusAfterBoot.servers, 'worker server set must include the migrated managed server');
  assert.equal(statusAfterBoot.servers.context7.downstream.state, 'cold', 'must never have spawned the downstream child at boot');

  // 3b. The fixture ~/.claude.json now routes context7 at the gateway URL.
  const claudeAfter = readClaudeJson(homeDir);
  const routed = claudeAfter.mcpServers.context7;
  assert.equal(routed.type, 'http');
  assert.equal(routed.url, `http://127.0.0.1:${port}/mcp/context7`);

  // 3c. THE CALL LEG: atomically rewrite the gateway config, swapping
  // context7's command/args to the local echo fixture (the boot-time command
  // is never spawned — no tool call has happened yet, so nothing above
  // exercised it), let the reload pick it up, then perform a REAL MCP
  // initialize + tools/call over HTTP against the worker's bound port. The
  // downstream is still cold, so the child the call spawns is the FIRST one —
  // and it reports its own argv, which is what proves the reloaded args (not
  // the boot-time ones) are the config the serving child actually ran.
  const swapped = readGatewayConfigFile(homeDir);
  swapped.servers.context7 = {
    ...swapped.servers.context7,
    command: process.execPath,
    args: [ECHO_SERVER, AFTER_RELOAD_ARG],
    cwd: homeDir,
    env: {},
  };
  atomicRewriteConfig(configPath, swapped);
  const reloadSent = client.reload();
  assert.equal(reloadSent, true, 'client.reload() must have a live connected child to message');

  // Poll on the reload event itself; the deadline is the tier hang guard, not a verdict.
  const statusAfterReload = await waitFor(async () => {
    const status = await client.fetchStatus();
    return status && status.reloadCount >= 1 ? status : null;
  }, { intervalMs: 100, label: 'gateway worker reported the config reload' });
  assert.ok('context7' in statusAfterReload.servers, 'context7 must still be in the routing table after reload');
  assert.equal(statusAfterReload.configError, null, 'the swapped config must be valid and accepted');

  const boundPort = client.state.port;
  assert.ok(boundPort, 'client must know the worker\'s actual bound port');

  const sessionId = await initSession(boundPort, 'context7');
  const callResult = await callEcho(boundPort, 'context7', sessionId, 'first-activation');
  assert.equal(callResult.status, 200, `tools/call must succeed: ${callResult.body}`);
  assert.match(callResult.body, /first-activation/, 'the echo fixture must actually have handled the call');
  const facts = echoFacts(callResult.body);
  assert.equal(facts.arguments.value, 'first-activation', 'the call argument must round-trip through the real gateway');
  assert.deepEqual(
    facts.argv,
    [ECHO_SERVER, AFTER_RELOAD_ARG],
    'the serving child must have been spawned with the RELOADED args',
  );
  assert.equal(facts.cwd, homeDir, 'the admitted absolute cwd must reach the downstream child');

  // 4. Zero-restart assertion: the worker was NEVER restarted across the
  // whole boot -> reload -> call sequence — same pid throughout, and the
  // client's own restart counter stayed at 0.
  const finalStatus = await client.fetchStatus();
  assert.equal(client.state.pid, bootPid, 'worker pid must never have changed (no restart)');
  assert.equal(client.state.restarts, 0, 'client-side restart counter must stay 0');
  assert.ok(finalStatus.reloadCount >= 1, 'the config swap must have gone through a reload, not a restart');
  assert.equal(finalStatus.pid, bootPid, 'the /_status pid must match the original boot pid too');
});

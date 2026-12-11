'use strict';
// Gateway boot instrumentation — logging
// only, no ordering/timing/heartbeat change. This suite pins the exact line
// shapes the brief specifies, for a cold start (probe -> fork -> ready),
// an adoption (probe outcome adopted=true), and three missed adopted-
// heartbeats (missed-heartbeats line -> restart-scheduled line).
//
// Hermetic: the cold-start test really forks the fixture worker (mirrors
// tests-e2e/mcp-gateway-client.test.js's own idiom) but points the client's
// probe-and-adopt at a distinct, definitely-unbound test port so the real
// network probe resolves via ECONNREFUSED fast — never 3456/3457/3458 (hard
// rule). The adoption and missed-heartbeat tests monkeypatch the client's
// own internal seams (`_probeAndAdopt`, `_armAdoptedHealthWatch`'s port)
// directly rather than standing up a second real gateway — the sibling suites
// already cover the adoption/heartbeat MECHANICS; this suite only pins the
// LOG LINES layered on top of them.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const Module = require('node:module');
const os = require('node:os');
const path = require('node:path');

const { waitFor } = require('../../../tools/wait-for');
const { McpGatewayClient } = require('../lib/mcp-gateway-client');
const { _startGatewayWithMigration, _resetForTests } = require('../lib/mcp-gateway-boot');

const FAKE_WORKER_READY = `
process.send({ type: 'ready', port: 0 });
process.on('message', (m) => { if (m && m.type === 'shutdown') process.exit(0); });
setInterval(() => {}, 1000);
`;

function writeWorker(dir, name, code) {
  const workerPath = path.join(dir, name);
  fs.writeFileSync(workerPath, code);
  return workerPath;
}

// Captures console.log lines carrying the '[mcp-gateway]' prefix the gateway
// adds — restored in t.after() regardless of how the test ends.
function captureGatewayLog(t) {
  const lines = [];
  const realLog = console.log;
  console.log = (...args) => {
    const text = args.join(' ');
    if (text.startsWith('[mcp-gateway]')) lines.push(text);
    else realLog(...args);
  };
  t.after(() => { console.log = realLog; });
  return lines;
}

// Deliberately NOT 3456/3457/3458 (hard rule) — a high port nothing in this
// test environment binds, so probeHealthz()'s connect attempt fails fast via
// ECONNREFUSED instead of waiting out a timeout.
const UNBOUND_TEST_PORT = '41987';

test('cold start: start:probe-and-adopt -> probe outcome adopted=false -> fork -> ready, in order', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-mcp-gw-boot-log-'));
  const workerPath = writeWorker(dir, 'worker.js', FAKE_WORKER_READY);
  const env = { MEMDA_MCP_GATEWAY_PORT: UNBOUND_TEST_PORT };
  // No adoptProbeTimeoutMs override: the production default is 300 ms
  // (lib/mcp-gateway-client.js:42, read at :113/:341), longer than the old
  // 50 ms literal, and the probe targets an unbound port so it resolves on
  // ECONNREFUSED either way.
  const client = new McpGatewayClient({ workerPath, env });
  const lines = captureGatewayLog(t);
  t.after(async () => {
    await client.stop().catch(() => {});
    fs.rmSync(dir, { recursive: true, force: true });
    _resetForTests();
  });

  await _startGatewayWithMigration({
    migrate: () => Promise.resolve(),
    startClient: () => client.start(),
    warn: () => { throw new Error('warn should not fire on the happy path'); },
    env,
  });

  const idx = (needle) => lines.findIndex((l) => l.includes(needle));
  const startIdx = idx('start: probe-and-adopt');
  const probeIdx = idx('probe outcome adopted=false');
  const forkIdx = idx('fork pid=');
  const readyIdx = idx('ready pid=');

  assert.ok(startIdx >= 0, `missing "start: probe-and-adopt" line: ${JSON.stringify(lines)}`);
  assert.ok(probeIdx >= 0, `missing "probe outcome adopted=false" line: ${JSON.stringify(lines)}`);
  assert.ok(forkIdx >= 0, `missing "fork pid=" line: ${JSON.stringify(lines)}`);
  assert.ok(readyIdx >= 0, `missing "ready pid=" line: ${JSON.stringify(lines)}`);
  assert.ok(
    startIdx < probeIdx && probeIdx < forkIdx && forkIdx < readyIdx,
    `expected start < probe < fork < ready, got: ${JSON.stringify(lines)}`,
  );
  // Every boot line carries the "+Nms" since-spawn suffix.
  for (const line of lines) assert.match(line, /\(\+\d+ms/);
});

test('adoption: probe outcome adopted=true carries the adopted pid and generation=match', async (t) => {
  const client = new McpGatewayClient({ workerPath: '/dev/null/unused', env: { MEMDA_MCP_GATEWAY_PORT: UNBOUND_TEST_PORT } });
  client.state.pid = 12345;
  client._probeAndAdopt = async () => ({ adopted: true, reason: 'adopted' });
  const lines = captureGatewayLog(t);

  await client._startInternal();

  const line = lines.find((l) => l.includes('probe outcome'));
  assert.ok(line, `expected a probe outcome line: ${JSON.stringify(lines)}`);
  assert.match(line, /probe outcome adopted=true pid=12345 generation=match \(\+\d+ms\)/);
});

test('adopted gateway missing 3 heartbeats: "missed 3 heartbeats" line precedes "restart scheduled"', async (t) => {
  const client = new McpGatewayClient({
    workerPath: '/dev/null/unused',
    env: { MEMDA_MCP_GATEWAY_PORT: UNBOUND_TEST_PORT },
    adoptedHealthPollMs: 10,
    // No adoptActionTimeoutMs override: production default 500 ms
    // (lib/mcp-gateway-client.js:44, read at :115). The heartbeat budget is
    // Math.max(this.adoptActionTimeoutMs, 2000) = 2000 ms at :406 either way,
    // and each beat fails fast on the unbound port, so the old 50 ms literal
    // was inert.
  });
  const port = Number(UNBOUND_TEST_PORT);
  client._adopted = true;
  client.state = { ...client.state, running: true, pid: 99999, port, adopted: true };
  const lines = captureGatewayLog(t);
  t.after(() => client.stop().catch(() => {}));

  client._armAdoptedHealthWatch(port);

  await waitFor(() => lines.some((l) => l.includes('missed 3 heartbeats')), {
    label: 'missed 3 heartbeats line',
  });

  const missIdx = lines.findIndex((l) => l.includes('missed 3 heartbeats'));
  const restartIdx = lines.findIndex((l) => l.includes('restart scheduled'));
  assert.ok(missIdx >= 0, `missing "missed 3 heartbeats" line: ${JSON.stringify(lines)}`);
  assert.ok(restartIdx >= 0, `missing "restart scheduled" line: ${JSON.stringify(lines)}`);
  assert.ok(missIdx < restartIdx, `expected missed-heartbeats before restart-scheduled, got: ${JSON.stringify(lines)}`);
  assert.match(lines[missIdx], new RegExp(`adopted gateway at port ${port} missed 3 heartbeats — restarting \\(\\+\\d+ms\\)`));
  assert.match(lines[restartIdx], /restart scheduled in \d+ms \(streak=\d+\): Adopted gateway at port \d+ missed \d+ consecutive adopt heartbeats/);
});

// ---------------------------------------------------------------------------
// Boot behavior when the migration REFUSES with a fixed
// ClientConfigError: the originals are untouched, the outcome is a safe
// 'failed', and the client start still runs (ordering preserved). No raw
// path/exception text may reach the boot warn line.
// ---------------------------------------------------------------------------

const { ClientConfigError, isClientConfigError } = require('../lib/mcp-client-config');
const { getGatewayMigrateOutcome } = require('../lib/mcp-gateway-boot');

test('a typed migrate refusal preserves originals, reports safe failed, and still reaches startClient', async (t) => {
  _resetForTests();
  t.after(() => { _resetForTests(); });

  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-mcp-gw-boot-refusal-'));
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
  const claudePath = path.join(homeDir, '.claude.json');
  const original = `${JSON.stringify({ mcpServers: { 'codebase-memory-mcp': { command: 'codebase-memory-mcp' } } }, null, 2)}\n`;
  fs.writeFileSync(claudePath, original);

  const warns = [];
  const started = [];
  const refusal = new ClientConfigError('CLIENT_CONFIG_CONTEXT_UNSUPPORTED');

  await _startGatewayWithMigration({
    migrate: () => Promise.reject(refusal),
    startClient: () => { started.push(true); return Promise.resolve(); },
    warn: (message) => warns.push(String(message)),
    env: { MEMDA_MCP_GATEWAY_PORT: UNBOUND_TEST_PORT },
  });

  // Ordering: the migrate step resolved (as a refusal) BEFORE startClient ran.
  assert.equal(started.length, 1, 'startClient still runs after a failed migrate');
  assert.equal(getGatewayMigrateOutcome(), 'failed', 'the outcome is a safe static failed');

  // The refusal is a fixed code with fixed text — never a raw path or cause.
  assert.ok(isClientConfigError(refusal));
  assert.equal(refusal.message, 'client configuration is outside the supported subset; nothing was changed');
  assert.ok(warns.length >= 1);
  for (const line of warns) {
    assert.ok(!line.includes(homeDir), `no raw path in a boot warn line: ${line}`);
    assert.ok(!/ at .*:\d+:\d+/.test(line), `no stack frames in a boot warn line: ${line}`);
  }
  // Nothing on disk moved: the boot path never writes configuration itself.
  assert.equal(fs.readFileSync(claudePath, 'utf8'), original);
});

test('a raw (unclassified) migrate failure still cannot leak a path through the fixed-code boundary', async (t) => {
  _resetForTests();
  t.after(() => { _resetForTests(); });

  const warns = [];
  const started = [];
  await _startGatewayWithMigration({
    migrate: () => Promise.reject(new Error('fixture-sensitive-error')),
    startClient: () => { started.push(true); return Promise.resolve(); },
    warn: (message) => warns.push(String(message)),
    env: { MEMDA_MCP_GATEWAY_PORT: UNBOUND_TEST_PORT },
  });
  assert.equal(started.length, 1);
  assert.equal(getGatewayMigrateOutcome(), 'failed');
  for (const line of warns) {
    assert.equal(line, `[memda] MCP gateway auto-migrate failed: ${new ClientConfigError('CLIENT_CONFIG_UPDATE_FAILED').message}`);
    assert.doesNotMatch(line, /fixture-sensitive-error/);
  }
});

// ---------------------------------------------------------------------------
// The failure whose own DIAGNOSTIC read throws. The boot owner
// keeps a genuine owned error's message, and every other case (including a
// classification probe that throws) returns the SAME fixed fallback text.
// ---------------------------------------------------------------------------

test('a classification probe that throws still yields the same fixed fallback message', async () => {
  const bootPath = require.resolve('../lib/mcp-gateway-boot');
  const savedBoot = require.cache[bootPath];
  const realConfig = require('../lib/mcp-client-config');
  const originalLoad = Module._load;

  const warns = [];
  const started = [];
  let outcome = null;
  // The probe the boot owner calls throws for this one failure value: it must
  // return its explicit fixed fallback rather than propagate the probe failure.
  // The module seam is restored in `finally` — no production flag is involved.
  Module._load = function patchedLoad(request, parent, isMain) {
    if (request === './mcp-client-config' && parent && parent.filename === bootPath) {
      return Object.assign({}, realConfig, {
        isClientConfigError: () => { throw new Error('hostile-probe'); },
      });
    }
    return originalLoad.apply(this, arguments);
  };
  try {
    delete require.cache[bootPath];
    const freshBoot = require('../lib/mcp-gateway-boot');
    await freshBoot._startGatewayWithMigration({
      migrate: () => Promise.reject(new Error('hostile-probe')),
      startClient: () => { started.push(true); return Promise.resolve(); },
      warn: (message) => warns.push(String(message)),
      env: { MEMDA_MCP_GATEWAY_PORT: UNBOUND_TEST_PORT },
    });
    outcome = freshBoot.getGatewayMigrateOutcome();
  } finally {
    Module._load = originalLoad;
    delete require.cache[bootPath];
    if (savedBoot) require.cache[bootPath] = savedBoot;
  }

  assert.equal(started.length, 1, 'startClient still runs (ordering preserved)');
  assert.equal(outcome, 'failed');
  assert.equal(warns.length, 1);
  assert.equal(warns[0], `[memda] MCP gateway auto-migrate failed: ${new ClientConfigError('CLIENT_CONFIG_UPDATE_FAILED').message}`);
  assert.doesNotMatch(warns[0], /hostile-probe/);
});

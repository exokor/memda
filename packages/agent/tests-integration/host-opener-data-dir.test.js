'use strict';

// Host-spawned openers (the MCP stdio fallback) must
// resolve the SERVED brain or open nothing, open read-only, and hand writes
// to the daemon.
//
// Hermetic: every dir is a fresh tmpdir; the one test that exercises the true
// os.homedir()-based default (no MEMDA_LIVE_DATA_DIR override) saves/restores
// process.env.HOME around itself. This file NEVER opens ~/.memda/live-data,
// ~/.memda/data, or ports 3456/3457 — every daemon handoff in here targets an
// ephemeral stub HTTP server or a port confirmed unused just before the call.

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawn } = require('node:child_process');

const { resolveServedBrainDbPath, BRAIN_DB_FILENAME } = require('../lib/live-data-role-guard');
const { pickPortNumber } = require('../tests/helpers/reserved-ports');
const { waitFor } = require('../../../tools/wait-for');

// The child answers one JSON-RPC line per request. Wait on the parsed line the
// next assertion reads, with tools/wait-for.js owning the deadline (hang guard);
// a failure still names the child's stderr.
function makeWaitForLines(lines, stderrText) {
  return async (count) => {
    try {
      await waitFor(() => lines.length >= count, {
        intervalMs: 50,
        label: `memda-mcp-stdio response line ${count}`,
      });
    } catch (error) {
      throw new Error(`${error.message}; stderr=${stderrText()}`);
    }
  };
}

// live-data-role-guard.js's header comment claims this equality; keep it honest.

// process.env minus the named keys. A list, not a destructuring: if two keys ever collapse onto
// one name in the oss export rename, two equal names in one destructuring are a SyntaxError
// there (oss parity core-alone), while a repeated list entry is harmless.
function envWithout(...keys) {
  const env = { ...process.env };
  for (const key of keys) delete env[key];
  return env;
}

test('BRAIN_DB_FILENAME stays in sync with brain.js\'s own export', () => {
  assert.equal(BRAIN_DB_FILENAME, require('../brain').BRAIN_DB_FILENAME);
});

const tmpDirs = [];
function makeTmpDir(name) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `memda-host-opener-${name}-`));
  tmpDirs.push(dir);
  return dir;
}
after(() => {
  for (const dir of tmpDirs) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* expected: best-effort tmpdir cleanup */ }
  }
});

// These callers want a port number that stays unused for the whole
// test (simulating an unreachable daemon), never a probe-then-close number
// that something else on the host could grab before it's used. Lease it.
async function findUnusedPort() {
  return pickPortNumber();
}

// -- resolveServedBrainDbPath: resolution order + refusal ------------------

test('resolveServedBrainDbPath: explicit --db-path wins over MEMDA_DATA_DIR and live-data', () => {
  const dir = makeTmpDir('explicit');
  const explicitPath = path.join(dir, 'explicit.db');
  const result = resolveServedBrainDbPath({
    explicitDbPath: explicitPath,
    env: { MEMDA_DATA_DIR: path.join(dir, 'other-data') },
  });
  assert.equal(result.dbPath, path.resolve(explicitPath));
  assert.equal(result.source, 'explicit');
});

test('resolveServedBrainDbPath: MEMDA_DATA_DIR wins over live-data', () => {
  const dataDir = makeTmpDir('env-data');
  const liveDataDir = makeTmpDir('env-live');
  fs.writeFileSync(path.join(liveDataDir, 'instance-id.json'), '{}');
  const result = resolveServedBrainDbPath({
    env: { MEMDA_DATA_DIR: dataDir, MEMDA_LIVE_DATA_DIR: liveDataDir },
  });
  assert.equal(result.dbPath, path.join(dataDir, 'memda-brain.db'));
  assert.equal(result.source, 'env');
});

test('resolveServedBrainDbPath: a live-data dir holding instance-id.json is served', () => {
  const liveDataDir = makeTmpDir('live-served');
  fs.writeFileSync(path.join(liveDataDir, 'instance-id.json'), '{}');
  const result = resolveServedBrainDbPath({ env: { MEMDA_LIVE_DATA_DIR: liveDataDir } });
  assert.equal(result.dbPath, path.join(liveDataDir, 'memda-brain.db'));
  assert.equal(result.source, 'live-data');
});

test('resolveServedBrainDbPath: a live-data dir WITHOUT instance-id.json refuses and never mkdirs/creates a db', () => {
  const liveDataDir = makeTmpDir('live-unserved');
  const result = resolveServedBrainDbPath({ env: { MEMDA_LIVE_DATA_DIR: liveDataDir } });
  assert.deepEqual(result, { dbPath: null, reason: 'no_served_brain' });
  assert.equal(fs.existsSync(path.join(liveDataDir, 'memda-brain.db')), false);
});

test('resolveServedBrainDbPath: a temp HOME with no served live-data refuses, never touches ~/.memda/data', () => {
  const fakeHome = makeTmpDir('home-default');
  const savedHome = process.env.HOME;
  process.env.HOME = fakeHome;
  try {
    // No explicit path, no MEMDA_DATA_DIR, no MEMDA_LIVE_DATA_DIR override —
    // this exercises the TRUE default fallback (resolveLiveDataDir ->
    // os.homedir(), which Node resolves from process.env.HOME on POSIX).
    const result = resolveServedBrainDbPath({ env: {} });
    assert.deepEqual(result, { dbPath: null, reason: 'no_served_brain' });
    assert.equal(fs.existsSync(path.join(fakeHome, '.memda')), false, 'must never create ~/.memda under the fake HOME');
  } finally {
    if (savedHome === undefined) delete process.env.HOME; else process.env.HOME = savedHome;
  }
});

// -- The MCP stdio fallback opens the served brain read-only ---------

test('memda-mcp-stdio.js: with a served live-data brain, the embedded fallback opens it read-only and serves a tool call', async () => {
  const liveDataDir = makeTmpDir('mcp-stdio-served');
  fs.writeFileSync(path.join(liveDataDir, 'instance-id.json'), JSON.stringify({ instanceId: 'test-instance' }));
  const dbPath = path.join(liveDataDir, 'memda-brain.db');
  const brainPath = path.join(__dirname, '..', 'brain.js');
  // Create + migrate the served db in its OWN process (never in this test
  // file's process, which must not carry brain.js's module-level `db`
  // singleton open across other tests in this file).
  execFileSync(process.execPath, [
    '-e',
    `const brain = require(${JSON.stringify(brainPath)}); brain.initDb(${JSON.stringify(dbPath)}); brain.closeDb(true);`,
  ]);

  const unusedPort = await findUnusedPort(); // daemon proxy must fail fast, never reach a real daemon
  const bin = path.join(__dirname, '..', 'bin', 'memda-mcp-stdio.js');
  // memda-mcp-stdio.js's own daemon port lookup (_memdaPort()) reads MEMDA_PORT
  // (no underscore) or PORT — NOT MEMDA_PORT, which is a different
  // var read elsewhere (brain.js's DATA_DIR family). Strip every port var the
  // real host environment might have set so the child can NEVER fall through
  // to its 3457 default and reach a real daemon.
  const restEnv = envWithout('MEMDA_DATA_DIR', 'MEMDA_LIVE_DATA_DIR', 'MEMDA_PORT', 'PORT', 'CTM_PROCESS_ROLE');
  const child = spawn(process.execPath, [bin], {
    env: {
      ...restEnv,
      MEMDA_LIVE_DATA_DIR: liveDataDir,
      MEMDA_MCP_EMBEDDED_DB: '1',
      MEMDA_PORT: String(unusedPort),
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  const lines = [];
  let buffer = '';
  child.stdout.on('data', (chunk) => {
    buffer += chunk;
    let idx = buffer.indexOf('\n');
    while (idx >= 0) {
      const line = buffer.slice(0, idx);
      buffer = buffer.slice(idx + 1);
      if (line.trim()) lines.push(JSON.parse(line));
      idx = buffer.indexOf('\n');
    }
  });
  let stderr = '';
  child.stderr.on('data', (chunk) => { stderr += chunk; });

  const waitForLines = makeWaitForLines(lines, () => stderr);

  try {
    child.stdin.write(`${JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'host-opener-test', version: '0' } },
    })}\n`);
    await waitForLines(1);

    child.stdin.write(`${JSON.stringify({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: {
        name: 'memda_lookup_context',
        arguments: {
          query: 'host opener probe',
          include_memories: false,
          include_sessions: false,
          include_ctm_operational: false,
          include_entities: false,
        },
      },
    })}\n`);
    await waitForLines(2);

    const toolResponse = lines[1];
    assert.equal(toolResponse.id, 2);
    assert.ok(toolResponse.result, `expected a tool result, got ${JSON.stringify(toolResponse)}; stderr=${stderr}`);
    assert.match(stderr, /using embedded read-only DB fallback at .*memda-brain\.db \(live-data\)/, `stderr=${stderr}`);
    assert.doesNotMatch(stderr, /\.memda[\\/]data/);
  } finally {
    child.stdin.end();
    child.kill();
  }
});

test('memda-mcp-stdio.js: no served brain — the embedded fallback refuses rather than opening ~/.memda/data', async () => {
  const fakeHome = makeTmpDir('mcp-stdio-unserved');
  const unusedPort = await findUnusedPort();
  const bin = path.join(__dirname, '..', 'bin', 'memda-mcp-stdio.js');
  const restEnv = envWithout('MEMDA_DATA_DIR', 'MEMDA_LIVE_DATA_DIR', 'MEMDA_PORT', 'PORT', 'HOME', 'CTM_PROCESS_ROLE');
  const child = spawn(process.execPath, [bin], {
    env: {
      ...restEnv,
      HOME: fakeHome,
      MEMDA_MCP_EMBEDDED_DB: '1',
      MEMDA_PORT: String(unusedPort),
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  const lines = [];
  let buffer = '';
  child.stdout.on('data', (chunk) => {
    buffer += chunk;
    let idx = buffer.indexOf('\n');
    while (idx >= 0) {
      const line = buffer.slice(0, idx);
      buffer = buffer.slice(idx + 1);
      if (line.trim()) lines.push(JSON.parse(line));
      idx = buffer.indexOf('\n');
    }
  });
  let stderr = '';
  child.stderr.on('data', (chunk) => { stderr += chunk; });

  const waitForLines = makeWaitForLines(lines, () => stderr);

  try {
    child.stdin.write(`${JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'host-opener-test', version: '0' } },
    })}\n`);
    await waitForLines(1);

    child.stdin.write(`${JSON.stringify({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'memda_lookup_context', arguments: { query: 'no served brain probe' } },
    })}\n`);
    await waitForLines(2);

    // The refusal throws out of initializeLocalBrain with no served brain to
    // report an id against — it surfaces as the stdio loop's generic internal-
    // error envelope (id: null), not a per-request error. The real assertion is
    // WHY: the log names MEMDA_NO_SERVED_BRAIN, and nothing was created.
    const toolResponse = lines[1];
    assert.ok(toolResponse.error, `expected an error response, got ${JSON.stringify(toolResponse)}`);
    assert.match(stderr, /MEMDA_NO_SERVED_BRAIN|no served Memda brain found/, `stderr=${stderr}`);
    assert.equal(fs.existsSync(path.join(fakeHome, '.memda')), false, 'must never create ~/.memda under the fake HOME');
  } finally {
    child.stdin.end();
    child.kill();
  }
});

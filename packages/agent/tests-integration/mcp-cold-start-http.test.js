'use strict';

delete process.env.CTM_PROCESS_ROLE;

const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { waitFor } = require('../../../tools/wait-for');

const fixture = path.join(__dirname, '..', 'tests', 'fixtures', 'mcp-cold-server-child.js');

async function runColdRequest(method) {
  const child = spawn(process.execPath, [fixture, method], {
    cwd: path.resolve(__dirname, '..'),
    env: { ...process.env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  let exitCode = null;
  let spawnError = null;
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (chunk) => { stdout += chunk; });
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  child.once('error', (err) => { spawnError = err; });
  child.once('exit', (code) => { exitCode = code; });

  // Already event-driven (polls the real child's exit/error, not a sleep) —
  // the ceiling was just too tight: booting a real HTTP server child cold
  // (module load + listen + one request) can legitimately take well over 3s
  // on a saturated host. No per-test `{ timeout }` in this file, so raise the
  // ceiling; a genuine hang still fails loudly via the file-level runner
  // timeout.
  const COLD_CHILD_TIMEOUT_MS = 30000;
  try {
    await waitFor(() => spawnError || exitCode !== null, {
      timeoutMs: COLD_CHILD_TIMEOUT_MS,
      intervalMs: 25,
      label: 'cold child exit',
    });
  } catch {
    child.kill('SIGKILL');
    throw new Error(`cold child exceeded ${COLD_CHILD_TIMEOUT_MS}ms; stdout=${stdout}; stderr=${stderr}`);
  }
  if (spawnError) throw spawnError;
  const line = stdout.trim().split('\n').filter(Boolean).at(-1);
  if (!line) throw new Error(`cold child emitted no result; code=${exitCode}; stderr=${stderr}`);
  try { return { code: exitCode, stderr, result: JSON.parse(line) }; }
  catch (error) { throw new Error(`invalid child result: ${error.message}; stdout=${stdout}`); }
}

for (const method of ['initialize', 'tools/list']) {
  test(`first cold HTTP ${method} request completes under the foreground tripwire`, async () => {
    const { code, stderr, result } = await runColdRequest(method);
    assert.equal(code, 0, stderr || result.fatal);
    assert.equal(result.cacheWasCold, true);
    assert.equal(result.error, null, JSON.stringify(result));
    assert.equal(result.response.statusCode, 200, JSON.stringify(result));
    assert.equal(result.unhandled.length, 0, JSON.stringify(result));
    // Structural proof, not a wall-clock budget: "completes under the
    // foreground tripwire" means the request handler never tripped
    // lib/foreground-contract.js's installSyncTripwires (a synchronous
    // fs/blocking call during request handling) — assert that verdict
    // directly (see tests/fixtures/mcp-cold-server-child.js) instead of
    // inferring it from an elapsed-ms budget that a cold module load can
    // legitimately blow through on a busy host without any tripwire firing.
    assert.equal(result.tripwireViolations, 0, `cold ${method} tripped the foreground sync-IO tripwire (took ${result.elapsedMs}ms)`);
  });
}

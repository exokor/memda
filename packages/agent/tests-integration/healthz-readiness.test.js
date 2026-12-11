'use strict';

// /healthz readiness dimensions — deps/migrations/gatewayConfig/mcp.
// Drives the real handler via a cold-boot child process (see
// tests/fixtures/healthz-server-child.js), same pattern as
// tests/mcp-cold-start-http.test.js, so this exercises the actual route, not
// a reimplementation of it.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const { spawn } = require('node:child_process');
const { waitFor } = require('../../../tools/wait-for');

const fixture = path.join(__dirname, '..', 'tests', 'fixtures', 'healthz-server-child.js');

function mkFixtureDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function runHealthz(extraEnv) {
  const child = spawn(process.execPath, [fixture], {
    cwd: path.resolve(__dirname, '..'),
    env: { ...process.env, ...extraEnv },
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
  // the ceiling was just too tight: booting a real HTTP server child (module
  // load + listen + one request) can legitimately take well over 5s on a
  // saturated host. No per-test `{ timeout }` in this file, so raise the
  // ceiling; a genuine hang still fails loudly via the file-level runner
  // timeout.
  const HEALTHZ_CHILD_TIMEOUT_MS = 30000;
  try {
    await waitFor(() => spawnError || exitCode !== null, {
      timeoutMs: HEALTHZ_CHILD_TIMEOUT_MS,
      intervalMs: 25,
      label: 'healthz child exit',
    });
  } catch {
    child.kill('SIGKILL');
    throw new Error(`healthz child exceeded ${HEALTHZ_CHILD_TIMEOUT_MS}ms; stdout=${stdout}; stderr=${stderr}`);
  }
  if (spawnError) throw spawnError;
  const line = stdout.trim().split('\n').filter(Boolean).at(-1);
  if (!line) throw new Error(`healthz child emitted no result; code=${exitCode}; stderr=${stderr}`);
  try { return { code: exitCode, stderr, result: JSON.parse(line) }; }
  catch (error) { throw new Error(`invalid child result: ${error.message}; stdout=${stdout}`); }
}

const PRE_EXISTING_READINESS_SHAPE = {
  shutting_down: 'boolean',
  mcp: 'boolean',
  budget: 'boolean',
  scheduler_recent_tick: 'boolean',
  zombie_suspect: 'boolean',
};

test('healthz: no deps-doctor report -> deps.ok null, reason no-report', async () => {
  const liveDataDir = mkFixtureDir('memda-healthz-noreport-');
  const { code, stderr, result } = await runHealthz({ MEMDA_LIVE_DATA_DIR: liveDataDir });
  assert.equal(code, 0, stderr);
  assert.equal(result.error, null, JSON.stringify(result));
  assert.equal(result.response.statusCode, 200, JSON.stringify(result));
  const body = JSON.parse(result.response.body);
  assert.deepEqual(body.readiness.deps, { ok: null, reason: 'no-report' });
});

test('healthz: clean deps-doctor report -> deps.ok true, additive-only shape', async () => {
  const liveDataDir = mkFixtureDir('memda-healthz-clean-');
  fs.writeFileSync(path.join(liveDataDir, 'deps-doctor-memda.json'), JSON.stringify({
    ok: true, missing: [], invalid: [], at: new Date().toISOString(),
  }));
  const { code, stderr, result } = await runHealthz({ MEMDA_LIVE_DATA_DIR: liveDataDir });
  assert.equal(code, 0, stderr);
  const body = JSON.parse(result.response.body);
  assert.equal(body.readiness.deps.ok, true);
  assert.equal(body.readiness.deps.missing, 0);
  assert.equal(body.readiness.deps.invalid, 0);
  assert.equal('missingNames' in body.readiness.deps, false);
  assert.equal('invalidNames' in body.readiness.deps, false);

  // Every pre-existing readiness key is still present with the
  // same type, plus the new keys.
  for (const [key, type] of Object.entries(PRE_EXISTING_READINESS_SHAPE)) {
    assert.ok(key in body.readiness, `missing pre-existing readiness key: ${key}`);
    assert.equal(typeof body.readiness[key], type, `readiness.${key} changed type`);
  }
  assert.ok('foreground_ledger_error' in body.readiness);
  assert.ok('deps' in body.readiness);
  assert.ok('migrations' in body.readiness);
  assert.ok('gatewayConfig' in body.readiness);
  assert.equal(body.readiness.gatewayConfig.running, false); // MEMDA_MCP_GATEWAY=0 in fixture
  assert.equal(body.readiness.migrations.gateway, 'skipped');
  assert.equal(typeof body.readiness.migrations.bootJobs.incomplete, 'number');
});

test('healthz: broken-tree deps-doctor report -> deps.ok false with counts + names', async () => {
  const liveDataDir = mkFixtureDir('memda-healthz-broken-');
  fs.writeFileSync(path.join(liveDataDir, 'deps-doctor-memda.json'), JSON.stringify({
    ok: false,
    missing: [{ name: 'left-pad', wanted: '^1.0.0' }],
    invalid: [{ name: 'sqlite3', wanted: '^5.0.0', found: '4.0.0' }],
    at: new Date().toISOString(),
  }));
  const { code, stderr, result } = await runHealthz({ MEMDA_LIVE_DATA_DIR: liveDataDir });
  assert.equal(code, 0, stderr);
  const body = JSON.parse(result.response.body);
  assert.equal(body.readiness.deps.ok, false);
  assert.equal(body.readiness.deps.missing, 1);
  assert.equal(body.readiness.deps.invalid, 1);
  assert.deepEqual(body.readiness.deps.missingNames, ['left-pad']);
  assert.deepEqual(body.readiness.deps.invalidNames, ['sqlite3']);
});

test('healthz: corrupt deps-doctor report -> deps null, HTTP still 200', async () => {
  const liveDataDir = mkFixtureDir('memda-healthz-corrupt-');
  fs.writeFileSync(path.join(liveDataDir, 'deps-doctor-memda.json'), '{ not valid json');
  const { code, stderr, result } = await runHealthz({ MEMDA_LIVE_DATA_DIR: liveDataDir });
  assert.equal(code, 0, stderr);
  assert.equal(result.response.statusCode, 200, JSON.stringify(result));
  const body = JSON.parse(result.response.body);
  assert.equal(body.ok, true);
  assert.equal(body.readiness.deps, null);
});

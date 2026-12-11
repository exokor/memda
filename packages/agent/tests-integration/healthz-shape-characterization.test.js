'use strict';

// Characterization pin for the /healthz answer shape
// in the HEALTHY case, recorded BEFORE the four health surfaces were folded into
// lib/health.js. The pin is the compact JSON body with volatile values replaced by type
// tokens — key ORDER, nesting, literal values and the absence of whitespace are all part of
// the pin, so a byte-level drift in the healthy answer (a reordered key, a pretty-printed
// body, a renamed field) fails here. Drives the real route through the cold-boot child
// fixture, same as tests-integration/healthz-readiness.test.js.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const { spawn } = require('node:child_process');
const { waitFor } = require('../../../tools/wait-for');

const fixture = path.join(__dirname, '..', 'tests', 'fixtures', 'healthz-server-child.js');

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

  try {
    // No timeoutMs: the child's exit (or argv[1]'s integration hang guard) is the only
    // thing that ends this wait.
    await waitFor(() => spawnError || exitCode !== null, {
      intervalMs: 25,
      label: 'healthz child exit',
    });
  } catch {
    child.kill('SIGKILL');
    throw new Error(`healthz child never exited (hang guard); stdout=${stdout}; stderr=${stderr}`);
  }
  if (spawnError) throw spawnError;
  const line = stdout.trim().split('\n').filter(Boolean).at(-1);
  if (!line) throw new Error(`healthz child emitted no result; code=${exitCode}; stderr=${stderr}`);
  try { return { code: exitCode, stderr, result: JSON.parse(line) }; }
  catch (error) { throw new Error(`invalid child result: ${error.message}; stdout=${stdout}`); }
}

// Volatile leaves → type tokens. Everything else must match literally.
function shapeOf(value, keyPath = '') {
  const VOLATILE = {
    'pid': '<number>',
    'uptime_s': '<number>',
    'liveness.heartbeat_ms_ago': '<number|null>',
    'wal': '<null|object>',
    'jobs_stale.count': '<number>',
    'jobs_stale.worst': '<string|null>',
    'jobs_stale.names': '<array>',
    'jobs_stale.entries': '<array>',
    'event_loop': '<{enabled:false}|{p99_ms:number}>',
    'governor.since_ms': '<number>',
    'governor.host.sampled_at': '<number>',
    'governor.floor': '<null|object>',
    'readiness.budget': '<boolean>',
    'readiness.scheduler_recent_tick': '<boolean>',
    'readiness.zombie.firstSystemicRejectAt': '<null|number>',
    'contract_mode': '<string>',
    'code.bootSha': '<string|null>',
    'code.headSha': '<string|null>',
    'code.buildHash': '<string|null>',
    'code.diskBuildHash': '<string|null>',
    'code.disk_hash_at': '<number|null>',
    // The boot-frozen memory capability report — pid/started_at/boot_sha are identity
    // metadata (volatile per process), the versions are literal and pinned below.
    'code.memory.pid': '<number>',
    'code.memory.started_at': '<string>',
    'code.memory.boot_sha': '<string|null>',
  };
  if (keyPath in VOLATILE) {
    const token = VOLATILE[keyPath];
    const t = value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value;
    const allowed = token.replace(/[<>]/g, '').split('|').map((s) => s.replace(/^\{.*$/, 'object'));
    assert.ok(allowed.includes(t), `${keyPath} has type ${t}, expected one of ${allowed.join('|')}`);
    if (keyPath === 'event_loop') {
      assert.ok(
        (Object.keys(value).length === 1 && value.enabled === false) || typeof value.p99_ms === 'number',
        `event_loop shape drifted: ${JSON.stringify(value)}`,
      );
    }
    return token;
  }
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = shapeOf(v, keyPath ? `${keyPath}.${k}` : k);
    return out;
  }
  return value;
}

const PINNED_HEALTHY_SHAPE = '{"ok":true,"pid":"<number>","uptime_s":"<number>","liveness":{"heartbeat_ms_ago":"<number|null>"},'
  + '"wal":"<null|object>","jobs_stale":{"count":"<number>","worst":"<string|null>","names":"<array>","entries":"<array>"},'
  + '"event_loop":"<{enabled:false}|{p99_ms:number}>",'
  + '"governor":{"level":"ok","reason":"ok","host":{"level":"ok","kernel_level":null,"swap_used_pct":null,"swap_used_bytes":null,"swap_total_bytes":null,"swapouts_delta":null,"pageout_sustained_samples":0,"sampled_at":"<number>"},"since_ms":"<number>","rejected_by_class":{"interactive":0,"background":0,"bulk":0},"floor":"<null|object>",'
  + '"rejected_by_reason":{},"active":[],"maxHeavy":2,"maxDbHeavy":1,"activeHeavy":0,"activeDbHeavy":0},'
  + '"readiness":{"shutting_down":false,"mcp":true,"deps":{"ok":null,"reason":"no-report"},'
  + '"migrations":{"gateway":"skipped","bootJobs":{"incomplete":0}},"gatewayConfig":{"running":false},'
  + '"budget":"<boolean>","scheduler_recent_tick":"<boolean>","zombie_suspect":false,"foreground_ledger_error":null,'
  + '"zombie":{"suspect":false,"firstSystemicRejectAt":"<null|number>","rejectsInWindow":0,"lastCode":null,"lastJob":null},"jobs_disabled":[],'
  // Appended after jobs_disabled — null in the cold-boot child because
  // the fixture never constructs a brain read pool.
  + '"brain_query":null},'
  + '"contract_mode":"<string>","write_lock":{"foreignHolder":null,"heldMs":null},'
  // Both hashes are null in the cold-boot child (require.main is the fixture, so the
  // build-identity boot block never runs) → disk_hash_at null, stale false, sha_moved false.
  // Appended after the existing code fields (append-only). capture_policy/recall_policy come
  // from the LOADED packages/agent/brain/agent-memory.js and agent-memory-recall.js exports;
  // context_state_policy from the LOADED brain/current-state-memory.js; usage_schema from the
  // LOADED lib/mcp-usage.js export — raised it to 2 (serialized flush + truthful stop result).
  // Appended query_context_policy from the LOADED
  // packages/shared/agent-memory-query.js export; capture_policy/recall_policy are 3 because that is what the
  // loaded writer/recall modules export today (the test below reads them, so the pin can never be
  // "the required value" dressed up as an observation).
  + '"code":{"bootSha":"<string|null>","headSha":"<string|null>","sha_moved":false,"buildHash":"<string|null>","diskBuildHash":"<string|null>","disk_hash_at":"<number|null>","stale":false,'
  + '"memory":{"schema":1,"pid":"<number>","started_at":"<string>","boot_sha":"<string|null>",'
  + '"capabilities":{"capture_policy":3,"recall_policy":3,"usage_schema":2,"context_state_policy":2,"query_context_policy":1}}},"schema":null}';

test('healthz: healthy-case answer is byte-identical modulo volatile values (key order, literals, compactness)', async () => {
  const liveDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-healthz-shape-'));
  const { code, stderr, result } = await runHealthz({ MEMDA_LIVE_DATA_DIR: liveDataDir });
  assert.equal(code, 0, stderr);
  assert.equal(result.error, null, JSON.stringify(result));
  assert.equal(result.response.statusCode, 200);
  const raw = result.response.body;
  const body = JSON.parse(raw);
  // Compact serialization: the wire bytes ARE JSON.stringify(body) — no whitespace, same order.
  assert.equal(raw, JSON.stringify(body), 'healthz body must be compact JSON.stringify output');
  assert.equal(JSON.stringify(shapeOf(body)), PINNED_HEALTHY_SHAPE);
});

// The honest, boot-frozen memory capability report. The shape pin
// above already fixes its key order and literal version values; these two cases prove WHERE those
// values come from and that nothing can upgrade them after boot.
test('code.memory reports the RUNNING child and the versions its LOADED modules export', async () => {
  const liveDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-healthz-memory-'));
  const { code, stderr, result } = await runHealthz({ MEMDA_LIVE_DATA_DIR: liveDataDir });
  assert.equal(code, 0, stderr);
  const child = JSON.parse(result.response.body);
  const memory = child.code.memory;
  assert.equal(memory.schema, 1);
  assert.equal(memory.pid, child.pid, "the report is the running child's OWN pid");
  assert.equal(typeof memory.started_at, 'string');
  assert.ok(Number.isFinite(Date.parse(memory.started_at)), `started_at must parse: ${memory.started_at}`);
  assert.ok(memory.boot_sha === null || /^[0-9a-f]{40}$/.test(memory.boot_sha),
    `boot_sha must be a full sha or null: ${memory.boot_sha}`);
  // The versions are read from the writer/recall/current-state/usage modules themselves — never
  // re-declared here, so a reader can never advertise a version the loaded code does not implement.
  const { CAPTURE_POLICY_VERSION } = require('../brain/agent-memory');
  const { RECALL_POLICY_VERSION } = require('../brain/agent-memory-recall');
  const { CURRENT_STATE_POLICY_VERSION } = require('../brain/current-state-memory');
  const { USAGE_SCHEMA_VERSION } = require('../lib/mcp-usage');
  // The shared automatic-memory query policy this process loaded. The report must equal the
  // LOADED export — the expected values here are observations of the modules, never a required list.
  const { QUERY_CONTEXT_POLICY_VERSION } = require('@memda/shared/agent-memory-query');
  assert.deepEqual(memory.capabilities, {
    capture_policy: CAPTURE_POLICY_VERSION,
    recall_policy: RECALL_POLICY_VERSION,
    // Wired the usage export; the value is the LOADED module's own constant, never a literal.
    usage_schema: USAGE_SCHEMA_VERSION,
    context_state_policy: CURRENT_STATE_POLICY_VERSION,
    query_context_policy: QUERY_CONTEXT_POLICY_VERSION,
  });
});

test('the memory report is frozen once at boot — a HEAD/source move cannot upgrade it', () => {
  const health = require('../lib/health');
  const runtime = require('../lib/agent-memory-runtime');
  // This process is not the /healthz child (that one boots the REAL server, which configures the
  // bootstrap itself), so simulate the same boot step explicitly: the higher-layer bootstrap freezes
  // the report from the real loaded exports, exactly once.
  assert.equal(runtime.snapshot(), null, 'nothing is configured until the boot step runs');
  const bootstrap = require('../memory/agent-memory-runtime-bootstrap');
  assert.equal(bootstrap.configure(), runtime.snapshot(), 'the bootstrap owns the one configure() call');

  const before = health.getCodeVersionStatus();
  assert.ok(before.memory, 'the boot step configured the report, never the status request itself');
  assert.equal(before.memory.boot_sha, runtime.snapshot().boot_sha,
    'the boot sha health captured in configureForHealth() is what the report carries');
  // A DIFFERENT checkout through the existing gitDir test seam (a temp dir with no .git above it,
  // so the seam reads a null boot sha) plus different injected hashes: the memory report must be the
  // very same frozen object — evidence about LOADED code, never a re-derivation of what is on disk.
  const moved = health.getCodeVersionStatus({ gitDir: os.tmpdir(), now: 0, buildHash: 'a'.repeat(40), diskBuildHash: 'b'.repeat(40) });
  assert.equal(moved.memory, before.memory, 'same frozen object, not a rebuilt one');
  assert.equal(health.getCodeVersionStatus().memory, before.memory);
  assert.equal(runtime.snapshot(), before.memory);
  assert.ok(Object.isFrozen(before.memory));
  assert.ok(Object.isFrozen(before.memory.capabilities));
  // The seam can pin a FIXTURE report for a test without initializing or replacing the runtime's own.
  const fixture = {
    schema: 1,
    pid: 7,
    started_at: '2026-01-01T00:00:00.000Z',
    boot_sha: null,
    capabilities: { capture_policy: null, recall_policy: null, usage_schema: null, context_state_policy: null },
  };
  assert.equal(health.getCodeVersionStatus({ memory: fixture }).memory, fixture);
  assert.equal(runtime.snapshot(), before.memory, 'injection never rewrites the process report');
});

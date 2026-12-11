'use strict';

// Meta-tests for tools/flag-lint.js. Runs the linter as a real child process
// against fixture trees built fresh in a tmp dir per test, the same way the
// reviewer will exercise it from the CLI. Mirrors
// tests/file-size-lint-meta.test.js / tests/silent-catch-lint.test.js
// conventions.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const script = path.join(__dirname, '..', '..', '..', 'tools', 'flag-lint.js');
const CTM_DIR = path.join(__dirname, '..');
const envFlags = require('../lib/env-flags');

function fixture(files = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-flag-lint-'));
  const project = path.join(root, 'project');
  fs.mkdirSync(path.join(project, 'src'), { recursive: true });
  fs.mkdirSync(path.join(project, 'lib'), { recursive: true });
  fs.mkdirSync(path.join(project, 'lint'), { recursive: true });
  for (const [name, source] of Object.entries(files)) {
    const file = path.join(project, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, source);
  }
  const configPath = path.join(project, 'lint', 'flag-read.config.json');
  fs.writeFileSync(configPath, JSON.stringify({
    roots: ['src', 'lib'],
    exclude: [],
    prefixes: ['CTM', 'MEMDA'],
    baselinePath: 'flag-read-baseline.json',
  }, null, 2));
  return { root, project, configPath, baselinePath: path.join(project, 'lint', 'flag-read-baseline.json') };
}

function run(ctx, args = []) {
  return spawnSync(process.execPath, [script, '--config', ctx.configPath, ...args], {
    cwd: ctx.project,
    env: { ...process.env, CTM_FLAG_LINT_ROOT: ctx.project },
    encoding: 'utf8',
  });
}

function writeBaseline(ctx, files) {
  fs.writeFileSync(ctx.baselinePath, JSON.stringify({ version: 1, files }, null, 2));
}

test('flag-lint fails with no baseline present', () => {
  const ctx = fixture({ 'src/a.js': "const x = process.env.CTM_FOO;\n" });
  const result = run(ctx);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /no baseline/);
});

test('flag-lint passes when every raw read is baselined', () => {
  const ctx = fixture({ 'src/a.js': "const x = process.env.CTM_FOO;\n" });
  writeBaseline(ctx, { 'src/a.js': ['CTM_FOO'] });
  const result = run(ctx);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /\[flag-lint\] ok/);
});

test('flag-lint fails on a NEW unregistered raw read', () => {
  const ctx = fixture({ 'src/a.js': "const x = process.env.CTM_FOO;\nconst y = process.env.CTM_BAR;\n" });
  writeBaseline(ctx, { 'src/a.js': ['CTM_FOO'] });
  const result = run(ctx);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /CTM_BAR/);
});

test('flag-lint ignores reads inside lib/env-flags.js', () => {
  const ctx = fixture({ 'lib/env-flags.js': "const x = process.env.CTM_FOO;\n" });
  writeBaseline(ctx, {});
  const result = run(ctx);
  assert.equal(result.status, 0, result.stderr);
});

test('--update-baseline shrinks but refuses to add', () => {
  const ctx = fixture({ 'src/a.js': "const x = process.env.CTM_FOO;\n" });
  writeBaseline(ctx, { 'src/a.js': ['CTM_FOO', 'CTM_GONE'] });
  const shrink = run(ctx, ['--update-baseline']);
  assert.equal(shrink.status, 0, shrink.stderr);
  const after = JSON.parse(fs.readFileSync(ctx.baselinePath, 'utf8'));
  assert.deepEqual(after.files['src/a.js'], ['CTM_FOO']);

  const ctx2 = fixture({ 'src/a.js': "const x = process.env.CTM_FOO;\nconst y = process.env.CTM_NEW;\n" });
  writeBaseline(ctx2, { 'src/a.js': ['CTM_FOO'] });
  const grow = run(ctx2, ['--update-baseline']);
  assert.equal(grow.status, 1);
  assert.match(grow.stderr, /would ADD/);
  const unchanged = JSON.parse(fs.readFileSync(ctx2.baselinePath, 'utf8'));
  assert.deepEqual(unchanged.files['src/a.js'], ['CTM_FOO']);
});

test('--init-baseline writes the full current inventory once, refuses to overwrite', () => {
  const ctx = fixture({ 'src/a.js': "const x = process.env.CTM_FOO;\nconst y = process.env.MEMDA_BAR;\n" });
  const init = run(ctx, ['--init-baseline']);
  assert.equal(init.status, 0, init.stderr);
  const baseline = JSON.parse(fs.readFileSync(ctx.baselinePath, 'utf8'));
  assert.deepEqual(baseline.files['src/a.js'], ['CTM_FOO', 'MEMDA_BAR']);

  const second = run(ctx, ['--init-baseline']);
  assert.equal(second.status, 1);
  assert.match(second.stderr, /refuses to overwrite/);
});

test('flag-lint --report exits 0 and lists the inventory without requiring a baseline', () => {
  const ctx = fixture({ 'src/a.js': "const x = process.env.CTM_FOO;\n" });
  const result = run(ctx, ['--report']);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /CTM_FOO/);
});

// --- Census T2-04: lib/session-jobs.js flag reads routed through lib/env-flags.js accessors ------
// The 18 raw reads session-jobs.js used to hold, as [env name, accessor key]. Kept literal so a
// renamed/removed accessor fails here instead of a call site silently reading the environment.
const SESSION_JOBS_FLAGS = [
  ['CTM_RELINK_READDIR_TTL_MS', 'relinkReaddirTtlMs'],
  ['CTM_STARTUP_MAINTENANCE_GRACE_MS', 'startupMaintenanceGraceMs'],
  ['CTM_MAINT_INTERACTIVE_DEFER_MS', 'maintInteractiveDeferMs'],
  ['CTM_MAINT_INTERACTIVE_MAX_DEFER_MS', 'maintInteractiveMaxDeferMs'],
  ['CTM_SESSION_COUNT_TRUTH', 'sessionCountTruth'],
  ['CTM_JSONL_RECON_OFFLOAD', 'jsonlReconOffload'],
  ['CTM_JSONL_RECON_PARSE_BATCH', 'jsonlReconParseBatch'],
  ['CTM_GHOST_REAPER_ROWS_PER_RUN', 'ghostReaperRowsPerRun'],
  ['CTM_METADATA_SYNC_ROWS_PER_RUN', 'metadataSyncRowsPerRun'],
  ['CTM_METADATA_SYNC_COLD_SWEEP_TICKS', 'metadataSyncColdSweepTicks'],
  ['CTM_METADATA_SYNC_WRITE_OFFLOAD', 'metadataSyncWriteOffload'],
  ['MEMDA_REPAIR_DISABLED', 'memdaRepairDisabled'],
  ['CTM_RELINK_STAT_READPOOL_TIMEOUT_MS', 'relinkStatReadpoolTimeoutMs'],
  ['CTM_MODEL_SYNC_INTERVAL_MS', 'modelSyncIntervalMs'],
  ['CTM_MODEL_SYNC_OFFLOAD', 'modelSyncOffload'],
  ['CTM_CURSOR_IMPORT_INTERVAL_MS', 'cursorImportIntervalMs'],
  ['CTM_OPENCODE_IMPORT_INTERVAL_MS', 'opencodeImportIntervalMs'],
  ['CTM_STARTUP_SCAN_OFFMAIN', 'startupScanOffmain'],
];

function withEnv(names, body) {
  const saved = new Map();
  for (const name of names) {
    saved.set(name, Object.prototype.hasOwnProperty.call(process.env, name) ? process.env[name] : undefined);
  }
  try {
    return body();
  } finally {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

function stubSessionJobsDeps(overrides = {}) {
  const noop = () => {};
  const db = { prepare: () => ({ all: () => [], get: () => null, run: () => {} }) };
  return {
    dbModule: { getDb: () => db, getDomainDb: () => db },
    getAllSessionFilesAsync: async () => [],
    encodeProjectEntry: () => '',
    sessions: new Map(),
    broadcastSessionList: noop,
    runAutoTitleGeneration: async () => {},
    healStartupTaskSessionIds: noop,
    sessionIntegrity: { runIntegrityCheck: () => ({}) },
    getAllSessionFiles: () => [],
    telemetry: { track: noop },
    syncCodingSessionModels: noop,
    statFilesOffThread: async () => new Map(),
    statTranscriptsOffThread: async () => new Map(),
    loadAgentSessionsCompactOffThread: async () => [],
    parseSessionMetaBatchOffThread: async (items) => items.map((it) => ({ filePath: it.filePath })),
    scanStartupTasksOffThread: async () => ({ rows: [], cols: [] }),
    flushSessionMetadataUpdatesOffThread: async () => ({}),
    readSessionMetadataBatchOffThread: async () => ({}),
    runDbOwnerOp: async () => ({}),
    isRestoreInProgress: () => false,
    getServerStartedAt: () => Date.now() - 10 * 60 * 1000,
    runCursorConversationImport: noop,
    runOpencodeConversationImport: noop,
    ...overrides,
  };
}

test('census T2-04: lib/session-jobs.js holds zero raw CTM_*/MEMDA_* reads in the flag-read lint', () => {
  const configPath = path.join(CTM_DIR, 'lint', 'flag-read.config.json');
  const env = { ...process.env };
  // The fixture run() helper sets CTM_FLAG_LINT_ROOT; this invocation must scan the REAL CTM tree.
  delete env.CTM_FLAG_LINT_ROOT;
  delete env.FLAG_LINT_ROOT;
  const result = spawnSync(process.execPath, [script, '--config', configPath, '--report'], {
    cwd: CTM_DIR,
    env,
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr);
  // Guard against a silently empty scan: the report is the full tree inventory.
  assert.match(result.stdout, /\[flag-lint\] inventory/);
  assert.match(result.stdout, /total \(file,flag\) pairs: \d+/);
  assert.doesNotMatch(result.stdout, /lib\/session-jobs\.js:/);
});

test('census T2-04: sessionJobsEnv accessors return the raw flag value verbatim (unset -> undefined)', () => {
  const accessors = envFlags.sessionJobsEnv;
  assert.ok(accessors, 'flags.sessionJobsEnv is exported');
  withEnv(SESSION_JOBS_FLAGS.map(([name]) => name), () => {
    for (const [name, key] of SESSION_JOBS_FLAGS) {
      assert.equal(typeof accessors[key], 'function', `${key} is an accessor`);
      delete process.env[name];
      assert.equal(accessors[key](), undefined, `${name} unset -> undefined`);
      for (const value of ['0', '1', ' 0', 'abc', '', '-5', '1.5']) {
        process.env[name] = value;
        assert.equal(accessors[key](), value, `${name}=${JSON.stringify(value)} comes back verbatim`);
      }
    }
  });
});

test('census T2-04: representative session-jobs intervals track the raw flag (unset/0/1) unchanged', () => {
  const { registerSessionJobs } = require('../lib/session-jobs');
  const names = ['CTM_MODEL_SYNC_INTERVAL_MS', 'CTM_CURSOR_IMPORT_INTERVAL_MS', 'CTM_OPENCODE_IMPORT_INTERVAL_MS'];
  const intervalsFor = (value) => {
    for (const name of names) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    const jobs = new Map();
    registerSessionJobs({ register: (job) => jobs.set(job.name, job) }, stubSessionJobsDeps());
    return {
      modelSync: jobs.get('model-sync').intervalMs,
      cursorImport: jobs.get('cursor-conversation-import').intervalMs,
      opencodeImport: jobs.get('opencode-conversation-import').intervalMs,
    };
  };
  withEnv(names, () => {
    // unset and '0' both fall to the call-site defaults (Number('0') || d === d), as before.
    const fallbacks = { modelSync: 5000, cursorImport: 3 * 60 * 1000, opencodeImport: 3 * 60 * 1000 };
    assert.deepEqual(intervalsFor(undefined), fallbacks);
    assert.deepEqual(intervalsFor('0'), fallbacks);
    // '1' is truthy -> Math.max floor applies, exactly as the raw read behaved.
    assert.deepEqual(intervalsFor('1'), { modelSync: 3000, cursorImport: 60 * 1000, opencodeImport: 60 * 1000 });
    // A value between the floors clamps per flag (3000 vs 60 000), never trimmed or normalised.
    assert.deepEqual(intervalsFor('7000'), { modelSync: 7000, cursorImport: 60 * 1000, opencodeImport: 60 * 1000 });
    // A value above every floor passes through untrimmed.
    assert.deepEqual(intervalsFor('90000'), { modelSync: 90000, cursorImport: 90000, opencodeImport: 90000 });
  });
});

test('census T2-04: every session-jobs call site keeps its original parser wrapper', () => {
  const source = fs.readFileSync(path.join(CTM_DIR, 'lib', 'session-jobs.js'), 'utf8');
  const wrappers = [
    'Math.max(0, Number(envFlags.sessionJobsEnv.relinkReaddirTtlMs()) || 1500)',
    'positiveInteger(envFlags.sessionJobsEnv.startupMaintenanceGraceMs(), 5 * 60 * 1000)',
    'positiveInteger(envFlags.sessionJobsEnv.maintInteractiveDeferMs(), 1500)',
    'positiveInteger(envFlags.sessionJobsEnv.maintInteractiveMaxDeferMs(), 20000)',
    "envFlags.sessionJobsEnv.sessionCountTruth() !== '0'",
    "envFlags.sessionJobsEnv.jsonlReconOffload() !== '0'",
    'Math.max(1, positiveInteger(envFlags.sessionJobsEnv.jsonlReconParseBatch(), 16))',
    'positiveInteger(envFlags.sessionJobsEnv.ghostReaperRowsPerRun(), 50)',
    'positiveInteger(envFlags.sessionJobsEnv.metadataSyncRowsPerRun(), 50)',
    'positiveInteger(envFlags.sessionJobsEnv.metadataSyncColdSweepTicks(), 10)',
    "envFlags.sessionJobsEnv.metadataSyncWriteOffload() !== '0'",
    "envFlags.sessionJobsEnv.memdaRepairDisabled() !== '1'",
    'positiveInteger(envFlags.sessionJobsEnv.relinkStatReadpoolTimeoutMs(), 10000)',
    'Math.max(3000, Number(envFlags.sessionJobsEnv.modelSyncIntervalMs()) || 5000)',
    "envFlags.sessionJobsEnv.modelSyncOffload() !== '0'",
    'Math.max(60 * 1000, Number(envFlags.sessionJobsEnv.cursorImportIntervalMs()) || 3 * 60 * 1000)',
    'Math.max(60 * 1000, Number(envFlags.sessionJobsEnv.opencodeImportIntervalMs()) || 3 * 60 * 1000)',
    "envFlags.sessionJobsEnv.startupScanOffmain() !== '0'",
  ];
  for (const wrapper of wrappers) {
    assert.ok(source.includes(wrapper), `session-jobs keeps the parser: ${wrapper}`);
  }
  // The module-load read stays at module load (top-level const, before any function).
  assert.match(source, /^const _RELINK_READDIR_TTL_MS = Math\.max\(0, Number\(envFlags\.sessionJobsEnv\.relinkReaddirTtlMs\(\)\) \|\| 1500\);/m);
});

// --- Census T2-05: lib/read-pool-client.js flag reads routed through lib/env-flags.js accessors ----
// The 12 raw reads read-pool-client.js used to hold, as [env name, accessor key]. Kept literal so a
// renamed/removed accessor fails here instead of a call site silently reading the environment.
const READ_POOL_CLIENT_FLAGS = [
  ['CTM_READPOOL_ISOLATE_INTERACTIVE', 'isolateInteractive'],
  ['CTM_READ_POOL_SIZE', 'readPoolSize'],
  ['CTM_READ_WORKER_OLD_MB', 'readWorkerOldMb'],
  ['CTM_READ_WORKER_YOUNG_MB', 'readWorkerYoungMb'],
  ['CTM_READ_WORKER_STACK_MB', 'readWorkerStackMb'],
  ['CTM_BULK_READ_PROCESS', 'bulkReadProcess'],
  ['CTM_READPOOL_OP_QUARANTINE', 'opQuarantine'],
  ['CTM_READPOOL_OP_QUARANTINE_THRESHOLD', 'opQuarantineThreshold'],
  ['CTM_READPOOL_OP_QUARANTINE_COOLDOWN_MS', 'opQuarantineCooldownMs'],
  ['CTM_LOAD_SHED', 'loadShed'],
  ['CTM_READPOOL_IDLE_RETIRE_MS', 'idleRetireMs'],
  ['CTM_READPOOL_IDLE_KEEP', 'idleRetireKeep'],
];
const READ_POOL_CLIENT_ENV_NAMES = READ_POOL_CLIENT_FLAGS.map(([name]) => name);
// Accessor keys that return the parsed value rather than the raw string (memory guards).
const MEMORY_GUARD_KEYS = new Set(['idleRetireMs', 'idleRetireKeep']);

// Construct the real class with every one of the 12 flags pinned to the SAME raw token, so each
// field is exercised by the value under test. Workers are only created lazily (in start()), so the
// constructor spawns none; the idle-retire interval it arms is unref'd and cleared by close().
async function readPoolFieldsForEnv(value, options = {}) {
  const { CtmReadPoolClient } = require('../lib/read-pool-client');
  let client;
  const snapshot = withEnv(READ_POOL_CLIENT_ENV_NAMES, () => {
    for (const name of READ_POOL_CLIENT_ENV_NAMES) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    client = new CtmReadPoolClient({ size: 1, ...options });
    return {
      opQuarantineEnabled: client._opQuarantineEnabled,
      opQuarantineThreshold: client._opQuarantineThreshold,
      opQuarantineCooldownMs: client._opQuarantineCooldownMs,
      loadSheddingEnabled: client._loadSheddingEnabled,
      idleRetireEnabled: client._idleRetireEnabled,
      idleRetireMs: client._idleRetireMs,
      idleRetireKeep: client._idleRetireKeep,
      bulkProcessEnabled: client._bulkProcessEnabled,
      resourceLimits: { ...client.resourceLimits },
    };
  });
  await client.close();
  return snapshot;
}

// The effective fields a raw read of the SAME token produces, computed independently of the code
// under test (the exact `Math.max(floor, Number(v) || default)` / `!== '0'` parsers at each site).
function expectedReadPoolFields(value) {
  const n = Number(value);
  return {
    opQuarantineEnabled: value !== '0',
    opQuarantineThreshold: Math.max(1, n || 2),
    opQuarantineCooldownMs: Math.max(1000, n || 5 * 60 * 1000),
    loadSheddingEnabled: value !== '0',
    idleRetireEnabled: value !== '0',
    idleRetireMs: Math.max(10_000, n || 10 * 60_000),
    idleRetireKeep: Math.max(1, n || 2),
    bulkProcessEnabled: value !== '0',
    resourceLimits: {
      maxOldGenerationSizeMb: Math.max(32, n || 768),
      maxYoungGenerationSizeMb: Math.max(8, n || 48),
      stackSizeMb: Math.max(1, n || 4),
    },
  };
}

async function readPoolSizeForEnv(value) {
  const { CtmReadPoolClient } = require('../lib/read-pool-client');
  let client;
  withEnv(['CTM_READ_POOL_SIZE'], () => {
    if (value === undefined) delete process.env.CTM_READ_POOL_SIZE;
    else process.env.CTM_READ_POOL_SIZE = value;
    // No `size` option: exercise _resolvePoolSize's own env read.
    client = new CtmReadPoolClient({ bulkProcessEnabled: false });
  });
  const size = client.size;
  await client.close();
  return size;
}

test('census T2-05: lib/read-pool-client.js holds zero raw CTM_* reads in the flag-read lint', () => {
  const configPath = path.join(CTM_DIR, 'lint', 'flag-read.config.json');
  const env = { ...process.env };
  // The fixture run() helper sets CTM_FLAG_LINT_ROOT; this invocation must scan the REAL CTM tree.
  delete env.CTM_FLAG_LINT_ROOT;
  delete env.FLAG_LINT_ROOT;
  const result = spawnSync(process.execPath, [script, '--config', configPath, '--report'], {
    cwd: CTM_DIR,
    env,
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr);
  // Guard against a silently empty scan: the report is the full tree inventory.
  assert.match(result.stdout, /\[flag-lint\] inventory/);
  assert.match(result.stdout, /total \(file,flag\) pairs: \d+/);
  assert.doesNotMatch(result.stdout, /lib\/read-pool-client\.js:/);
});

test('census T2-05: readPoolClientEnv accessors return the raw flag value verbatim (unset -> undefined)', () => {
  const accessors = envFlags.readPoolClientEnv;
  assert.ok(accessors, 'flags.readPoolClientEnv is exported');
  withEnv(READ_POOL_CLIENT_ENV_NAMES, () => {
    for (const [name, key] of READ_POOL_CLIENT_FLAGS) {
      if (MEMORY_GUARD_KEYS.has(key)) continue; // parsed accessors, pinned in the next test
      assert.equal(typeof accessors[key], 'function', key + ' is an accessor');
      delete process.env[name];
      assert.equal(accessors[key](), undefined, name + ' unset -> undefined');
      for (const value of ['0', '1', ' 0', 'abc', '', '-5', '1.5']) {
        process.env[name] = value;
        assert.equal(accessors[key](), value, name + '=' + JSON.stringify(value) + ' comes back verbatim');
      }
    }
  });
});

test('census T2-05: the memory-guard accessors keep the call-site parser and default (unset/0/1/floors)', () => {
  // CTM_READPOOL_IDLE_RETIRE_MS / CTM_READPOOL_IDLE_KEEP are memory guards: memory-guard-default-lint
  // needs their defaults beside the read, so these accessors return the parsed value, computed
  // exactly as the former raw read at the call site was.
  const accessors = envFlags.readPoolClientEnv;
  withEnv(['CTM_READPOOL_IDLE_RETIRE_MS', 'CTM_READPOOL_IDLE_KEEP'], () => {
    for (const value of [undefined, '0', '1', ' 0', 'abc', '', '-5', '1.5', '20000', '7']) {
      if (value === undefined) {
        delete process.env.CTM_READPOOL_IDLE_RETIRE_MS;
        delete process.env.CTM_READPOOL_IDLE_KEEP;
      } else {
        process.env.CTM_READPOOL_IDLE_RETIRE_MS = value;
        process.env.CTM_READPOOL_IDLE_KEEP = value;
      }
      const label = 'value ' + JSON.stringify(value);
      assert.equal(accessors.idleRetireEnabled(), value !== '0', label);
      assert.equal(accessors.idleRetireMs(), Math.max(10_000, Number(value) || 10 * 60_000), label);
      assert.equal(accessors.idleRetireKeep(), Math.max(1, Number(value) || 2), label);
    }
    delete process.env.CTM_READPOOL_IDLE_RETIRE_MS;
    delete process.env.CTM_READPOOL_IDLE_KEEP;
    // Pinned defaults: timer on, 10 min idle window, keep 2.
    assert.deepEqual(
      [accessors.idleRetireEnabled(), accessors.idleRetireMs(), accessors.idleRetireKeep()],
      [true, 10 * 60_000, 2],
    );
  });
});

test('census T2-05: read-pool-client fields track the raw flag token (unset/0/1/floors) unchanged', async () => {
  // Each token is applied to ALL 12 flags at once; every field is asserted against its own parser.
  for (const value of [undefined, '0', '1', ' 0', 'abc', '', '-5', '1.5', '1000']) {
    const actual = await readPoolFieldsForEnv(value);
    assert.deepEqual(actual, expectedReadPoolFields(value), 'fields for ' + JSON.stringify(value));
  }
  // options.bulkProcessEnabled === false wins over the env token, exactly as before.
  const off = await readPoolFieldsForEnv('1', { bulkProcessEnabled: false });
  assert.equal(off.bulkProcessEnabled, false);
});

test('census T2-05: CTM_READ_POOL_SIZE resolves through the same clamp/floor as the raw read', async () => {
  // In-range values pass through Math.trunc and the MAX_POOL_SIZE (12) clamp.
  assert.equal(await readPoolSizeForEnv('3'), 3);
  assert.equal(await readPoolSizeForEnv('2'), 2);
  assert.equal(await readPoolSizeForEnv('100'), 12);
  assert.equal(await readPoolSizeForEnv('1.9'), 1);
  // Anything not a finite >= 1 number (unset, '', '0', 'abc', negatives, fractions < 1) falls to
  // the core-aware default, which is clamped into [MIN_POOL_SIZE, MAX_POOL_SIZE].
  for (const value of [undefined, '', '0', 'abc', '-5', '0.5']) {
    const size = await readPoolSizeForEnv(value);
    assert.ok(Number.isInteger(size) && size >= 3 && size <= 12, 'core-aware default for ' + JSON.stringify(value) + ' -> ' + size);
  }
});

test('census T2-05: every read-pool-client call site keeps its original parser wrapper', () => {
  const source = fs.readFileSync(path.join(CTM_DIR, 'lib', 'read-pool-client.js'), 'utf8');
  const wrappers = [
    "const ISOLATE_INTERACTIVE = envFlags.readPoolClientEnv.isolateInteractive() !== '0';",
    'const raw = requested ?? envFlags.readPoolClientEnv.readPoolSize();',
    'maxOldGenerationSizeMb: Math.max(32, Number(options.maxOldGenerationSizeMb ?? envFlags.readPoolClientEnv.readWorkerOldMb()) || 768),',
    'maxYoungGenerationSizeMb: Math.max(8, Number(options.maxYoungGenerationSizeMb ?? envFlags.readPoolClientEnv.readWorkerYoungMb()) || 48),',
    'stackSizeMb: Math.max(1, Number(options.stackSizeMb ?? envFlags.readPoolClientEnv.readWorkerStackMb()) || 4),',
    "this._bulkProcessEnabled = options.bulkProcessEnabled !== false && envFlags.readPoolClientEnv.bulkReadProcess() !== '0';",
    "this._opQuarantineEnabled = envFlags.readPoolClientEnv.opQuarantine() !== '0';",
    'this._opQuarantineThreshold = Math.max(1, Number(envFlags.readPoolClientEnv.opQuarantineThreshold()) || 2);',
    'this._opQuarantineCooldownMs = Math.max(1000, Number(envFlags.readPoolClientEnv.opQuarantineCooldownMs()) || 5 * 60 * 1000);',
    "this._loadSheddingEnabled = envFlags.readPoolClientEnv.loadShed() !== '0';",
    'this._idleRetireEnabled = envFlags.readPoolClientEnv.idleRetireEnabled();',
    'this._idleRetireMs = envFlags.readPoolClientEnv.idleRetireMs();',
    'this._idleRetireKeep = envFlags.readPoolClientEnv.idleRetireKeep();',
  ];
  for (const wrapper of wrappers) {
    assert.ok(source.includes(wrapper), 'read-pool-client keeps the parser: ' + wrapper);
  }
  // The module-load read stays at module load (top-level const, before any function).
  assert.match(source, /^const ISOLATE_INTERACTIVE = envFlags\.readPoolClientEnv\.isolateInteractive\(\) !== '0';/m);
  // No raw env read survives outside the sanctioned accessor module.
  assert.doesNotMatch(source, /process\.env\.CTM_|process\.env\.MEMDA_/);
});

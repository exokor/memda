'use strict';

// Memory budget, "Child heap
// table" / "Worker-thread heap table".
//
//   Every listed spawn site builds its options from the memory profile
//   A forked child allocating past its cap exits with the V8 OOM and its supervisor
//                (SpawnBrokerClient) re-forks on the next call
//   A worker_threads worker allocating past its cap emits ERR_WORKER_OUT_OF_MEMORY and
//                its owner (the read pool) spawns a fresh worker on the next request
//
// The profile is INJECTED into workerOptions()/forkExecArgv(); nothing here mutates process.env at
// module top level. The OOM fixtures are written to a private temp dir (never in-tree).

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Worker } = require('node:worker_threads');

const { REPO_ROOT, projectDirs, NAME_TO_PROJECT } = require('../../../tools/lib-repo-layout');
const { getMemoryProfile } = require('@memda/shared/memory-profile');
const { workerOptions, forkExecArgv } = require('@memda/shared/worker-heap-options');
const { isWorkerMemoryLimitError } = require('../lib/worker-memory-limit');
const { CtmReadPoolClient } = require('../lib/read-pool-client');
const { SpawnBrokerClient } = require('../lib/spawn-broker-client');

const GIB = 1024 ** 3;
// The sibling project's directory comes from the tree's own layout table (never a literal `packages/agent/`),
// so the tools -> memda-oss export's re-homing of that workspace is followed.
const CTM_DIR = projectDirs().ctm;
const MEMDA_DIR = projectDirs()[NAME_TO_PROJECT.get('memda')];
const CTM_ROOT = path.join(REPO_ROOT, CTM_DIR);
const smallProfile = getMemoryProfile({ env: { MEMDA_MEMORY_PROFILE: 'small' }, totalmem: () => 16 * GIB });
const standardProfile = getMemoryProfile({ env: { MEMDA_MEMORY_PROFILE: 'standard' }, totalmem: () => 16 * GIB });
const silentLogger = { warn() {}, error() {}, info() {}, log() {}, debug() {} };

// Allocates JS heap until the isolate's old-gen cap trips ("Worker terminated due to reaching
// memory limit" for a worker_thread, an abort for a forked child).
const FIXTURE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-worker-heap-caps-'));
const ALLOC_FIXTURE = path.join(FIXTURE_DIR, 'alloc-heavy.js');
fs.writeFileSync(ALLOC_FIXTURE, 'const sink = [];\nfor (;;) { sink.push(new Array(200000).fill(sink.length)); }\n');

after(() => { try { fs.rmSync(FIXTURE_DIR, { recursive: true, force: true }); } catch { /* expected: best-effort temp cleanup */ } });

// The CTM worker_threads spawn sites the doc lists, each with the role string its
// call passes. `role` is the sizes.workerHeapMb key; the Worker's name becomes `ctm.<role>`.
const WORKER_SPAWN_SITES = [
  { file: 'lib/read-pool-worker-handle.js', role: 'readPool', pattern: /workerOptions\(\s*'readPool'/ },
  // db-owner-worker-client.js selects its role inline from `this.role` (one line, no extra local).
  { file: 'lib/db-owner-worker-client.js', role: 'dbOwner', pattern: /workerOptions\(\s*this\.role === 'maintenance'/ },
  { file: 'lib/db-owner-worker-client.js', role: 'dbOwnerMaintenance', pattern: /workerOptions\(\s*this\.role === 'maintenance'/ },
  { file: 'lib/launch-plan-pool.js', role: 'launchPlan', pattern: /workerOptions\(\s*'launchPlan'/ },
  { file: 'lib/mainloop-observability.js', role: 'mainWatchdog', pattern: /workerOptions\(\s*'mainWatchdog'/ },
  { file: 'lib/usage-ledger/client.js', role: 'usageLedger', pattern: /workerOptions\(\s*'usageLedger'/ },
  { file: 'server/init/05.js', role: 'headlessTerm', pattern: /workerOptions\(\s*'headlessTerm'/ },
  { file: 'lib/transcript-archive-client.js', role: 'transcriptArchive', pattern: /workerOptions\(\s*'transcriptArchive'/ },
  { file: 'lib/prompt-purge-transcript-client.js', role: 'promptPurge', pattern: /workerOptions\(\s*'promptPurge'/ },
  { file: 'lib/source-corpus/client.js', role: 'sourceCorpus', pattern: /workerOptions\(\s*'sourceCorpus'/ },
  { file: 'workers/shell-semantic-client.js', role: 'shellSemantic', pattern: /workerOptions\(\s*'shellSemantic'/ },
  { file: 'lib/model-proxy/local-token-count.js', role: 'localTokenCount', pattern: /workerOptions\(\s*'localTokenCount'/ },
  { file: 'lib/online-backup-worker-client.js', role: 'onlineBackup', pattern: /workerOptions\(\s*'onlineBackup'/ },
  { file: 'lib/microsoft-tunnel-worker-client.js', role: 'microsoftTunnel', pattern: /workerOptions\(\s*'microsoftTunnel'/ },
  // Runs inside worker processes (headless-term-worker / session-host-pool-process), not CTM main.
  { file: 'lib/host-self-truth-watchdog.js', role: 'hostSelfTruthWatchdog', pattern: /workerOptions\(\s*'hostSelfTruthWatchdog'/ },
  // The worker_threads transport is the non-default path — the doc adds the NAME only; the
  // fork path keeps its execArgv cap. So worktreeWorker is not a sizes.workerHeapMb key.
  { file: 'lib/worktree-worker-client.js', role: 'worktreeWorker', pattern: /workerOptions\(\s*'worktreeWorker'/, capped: false },
];

// The forked children the module lists, each with its sizes.childHeapMb
// key. `dir` is the owning workspace directory from the layout table (CTM_DIR / MEMDA_DIR — never a
// literal project name); `pattern` is the source shape that proves the site routes through
// forkExecArgv — a literal name where the site passes one, or the dynamic role variable where it
// selects per pool (runtime-process-pool.js).
const FORK_SPAWN_SITES = [
  { dir: CTM_DIR, segments: ['lib', 'spawn-broker-client.js'], name: 'ctm.spawnBroker', pattern: /forkExecArgv\(\s*'ctm\.spawnBroker'/ },
  { dir: CTM_DIR, segments: ['lib', 'worktree-worker-client.js'], name: 'ctm.worktreeWorker', pattern: /forkExecArgv\(\s*'ctm\.worktreeWorker'/ },
  { dir: CTM_DIR, segments: ['lib', 'watch-worker-client.js'], name: 'ctm.watchWorker', pattern: /forkExecArgv\(\s*'ctm\.watchWorker'/ },
  { dir: CTM_DIR, segments: ['lib', 'session-host-manager.js'], name: 'ctm.sessionHostPool', pattern: /forkExecArgv\(\s*'ctm\.sessionHostPool'/ },
  { dir: MEMDA_DIR, segments: ['lib', 'brain-owner-worker-client', 'parts', '01-unwrap-brain.js'], name: 'memda.brainOwner', pattern: /forkExecArgv\(\s*'memda\.brainOwner'/ },
  { dir: MEMDA_DIR, segments: ['lib', 'brain-read-pool-client', 'init', '01.js'], name: 'memda.brainRead', pattern: /forkExecArgv\(\s*'memda\.brainRead'/ },
  { dir: MEMDA_DIR, segments: ['lib', 'mcp-gateway-client', 'init', '01.js'], name: 'memda.mcpGateway', pattern: /forkExecArgv\(\s*'memda\.mcpGateway'/ },
  // runtime-process-pool.js picks the role from its pool name, so both literal role names must be
  // present and the call must pass `heapRole`.
  { dir: MEMDA_DIR, segments: ['lib', 'runtime-process-pool.js'], name: 'memda.dbProcess', pattern: /forkExecArgv\(\s*heapRole/ },
  { dir: MEMDA_DIR, segments: ['lib', 'runtime-process-pool.js'], name: 'memda.toolProcess', pattern: /forkExecArgv\(\s*heapRole/ },
];
const RUNTIME_POOL_PATH = path.join(REPO_ROOT, MEMDA_DIR, 'lib', 'runtime-process-pool.js');
const DB_OWNER_CLIENT_PATH = path.join(REPO_ROOT, CTM_DIR, 'lib', 'db-owner-worker-client.js');

test('workerOptions names every role ctm.<role> and applies the profile cap when lower', () => {
  // A deliberately huge base so the profile cap always wins — the "never raise" rule is proven
  // separately below.
  const huge = { maxOldGenerationSizeMb: 100000, maxYoungGenerationSizeMb: 100000 };
  for (const role of Object.keys(smallProfile.sizes.workerHeapMb)) {
    const cap = smallProfile.sizes.workerHeapMb[role];
    const options = workerOptions(role, { resourceLimits: { ...huge } }, smallProfile);
    assert.equal(options.name, `ctm.${role}`, role);
    if (cap == null) {
      assert.deepEqual(options.resourceLimits, huge, `${role} keeps its base limits`);
    } else {
      assert.equal(options.resourceLimits.maxOldGenerationSizeMb, cap.oldMb, `${role} old-gen`);
      if (cap.semiMb != null) assert.equal(options.resourceLimits.maxYoungGenerationSizeMb, cap.semiMb, `${role} young-gen`);
    }
  }
});

test('the standard profile caps NOTHING (the site keeps what it passes today)', () => {
  for (const role of Object.keys(standardProfile.sizes.workerHeapMb)) {
    assert.equal(standardProfile.sizes.workerHeapMb[role], null, role);
    const base = { resourceLimits: { maxOldGenerationSizeMb: 768, maxYoungGenerationSizeMb: 48 } };
    const options = workerOptions(role, base, standardProfile);
    assert.equal(options.name, `ctm.${role}`);
    assert.deepEqual(options.resourceLimits, base.resourceLimits, role);
  }
});

test('an existing limit is never raised, and workerData/env are preserved', () => {
  const base = { resourceLimits: { maxOldGenerationSizeMb: 32, maxYoungGenerationSizeMb: 4 }, workerData: { a: 1 }, env: { B: '2' } };
  const options = workerOptions('readPool', base, smallProfile);
  assert.deepEqual(options.resourceLimits, { maxOldGenerationSizeMb: 32, maxYoungGenerationSizeMb: 4 });
  assert.deepEqual(options.workerData, { a: 1 });
  assert.deepEqual(options.env, { B: '2' });
});

test('every listed CTM worker spawn site calls workerOptions(role)', () => {
  for (const { file, role, pattern, capped = true } of WORKER_SPAWN_SITES) {
    const source = fs.readFileSync(path.resolve(CTM_ROOT, file), 'utf8');
    assert.match(source, pattern, `${file} must build its options for role ${role}`);
    if (capped) {
      assert.ok(role in smallProfile.sizes.workerHeapMb, `${role} must be a sizes.workerHeapMb key (${file})`);
    } else {
      assert.ok(!(role in smallProfile.sizes.workerHeapMb), `${role} is name-only and must not be a sizes.workerHeapMb key (${file})`);
    }
  }
  // db-owner-worker-client.js picks its role from `this.role`, so both literals must appear.
  const dbOwnerSource = fs.readFileSync(DB_OWNER_CLIENT_PATH, 'utf8');
  assert.match(dbOwnerSource, /'dbOwner'/);
  assert.match(dbOwnerSource, /'dbOwnerMaintenance'/);
});

test('every listed forked child passes forkExecArgv(name)', () => {
  for (const { dir, segments, name, pattern } of FORK_SPAWN_SITES) {
    const source = fs.readFileSync(path.join(REPO_ROOT, dir, ...segments), 'utf8');
    assert.match(source, pattern, `${dir}/${segments.join('/')} must build execArgv for ${name}`);
    assert.ok(name in smallProfile.sizes.childHeapMb, `${name} must be a sizes.childHeapMb key`);
  }
  // runtime-process-pool.js selects its role from the pool name, so both literals must appear.
  const poolSource = fs.readFileSync(RUNTIME_POOL_PATH, 'utf8');
  assert.match(poolSource, /'memda\.dbProcess'/);
  assert.match(poolSource, /'memda\.toolProcess'/);
});

test('forkExecArgv emits the profile flags, keeps the site flags and never duplicates', () => {
  assert.deepEqual(forkExecArgv('ctm.spawnBroker', [], smallProfile), ['--max-old-space-size=128', '--max-semi-space-size=4']);
  assert.deepEqual(forkExecArgv('ctm.spawnBroker', [], standardProfile), ['--max-old-space-size=128']);
  assert.deepEqual(forkExecArgv('ctm.sessionHostPool', [], smallProfile), ['--max-old-space-size=512']);
  // The site's own flag is preserved, never duplicated.
  assert.deepEqual(forkExecArgv('memda.dbProcess', ['--max-old-space-size=384'], standardProfile), ['--max-old-space-size=384']);
  // A null profile entry leaves the array untouched (sessionHostPool is uncapped in standard).
  assert.deepEqual(forkExecArgv('ctm.sessionHostPool', ['--inspect'], standardProfile), ['--inspect']);
  // An explicit NODE_OPTIONS wins: no second flag is appended.
  const withNodeOptions = { ...smallProfile, env: { NODE_OPTIONS: '--max-old-space-size=900' } };
  assert.deepEqual(forkExecArgv('ctm.spawnBroker', [], withNodeOptions), ['--max-semi-space-size=4']);
});

test('forkExecArgv from an injected 64 MB profile yields --max-old-space-size=64', () => {
  const profile = { sizes: { childHeapMb: { 'ctm.spawnBroker': { oldMb: 64, semiMb: null } } } };
  assert.deepEqual(forkExecArgv('ctm.spawnBroker', [], profile), ['--max-old-space-size=64']);
});

test('a forked child past its cap dies, and its supervisor re-forks on the next call', async () => {
  // SpawnBrokerClient forks for real, with `execArgv` from the profile; the fixture
  // allocates past its cap and aborts, so start() rejects with an exit-shaped error. The next
  // start() is the client's existing re-fork path — it increments the restart counter.
  const client = new SpawnBrokerClient({ processPath: ALLOC_FIXTURE, readyWaitMs: 5000 });
  try {
    await assert.rejects(() => client.start(), /exited code=|exited/i);
    assert.equal(client._status.restarts, 0, 'the first fork is not a restart');
    assert.ok(client._status.exited >= 1, 'the child died');
    await assert.rejects(() => client.start(), /exited code=|exited/i);
    assert.equal(client._status.restarts, 1, 'the supervisor re-forked after the child died');
  } finally {
    await client.close();
  }
});

test('a worker_threads Worker pinned to a 16 MB profile cap dies with ERR_WORKER_OUT_OF_MEMORY', async () => {
  const options = workerOptions('readPool', { resourceLimits: { maxOldGenerationSizeMb: 16, maxYoungGenerationSizeMb: 8 } }, smallProfile);
  assert.equal(options.resourceLimits.maxOldGenerationSizeMb, 16);
  const error = await new Promise((resolve) => {
    const worker = new Worker(ALLOC_FIXTURE, options);
    worker.on('error', (err) => resolve(err));
    worker.on('exit', (code) => resolve(new Error(`worker exited ${code} without an error event`)));
  });
  assert.ok(isWorkerMemoryLimitError(error), `expected a memory-limit error, got ${error && (error.code || error.message)}`);
  assert.equal(error.code, 'ERR_WORKER_OUT_OF_MEMORY');
});

test('the read pool owner spawns a fresh worker after one dies on its cap', async () => {
  const client = new CtmReadPoolClient({
    size: 1,
    bulkProcessEnabled: false,
    workerPath: ALLOC_FIXTURE,
    maxOldGenerationSizeMb: 16,
    maxYoungGenerationSizeMb: 8,
    requestTimeoutMs: 5000,
    startTimeoutMs: 5000,
    logger: silentLogger,
  });
  try {
    const handle = client._workers[0];
    assert.equal(handle.worker, null, 'no worker before the first request');
    await assert.rejects(
      () => client.request('ping', {}),
      (err) => {
        assert.ok(
          isWorkerMemoryLimitError(err) || /exited|not running|memory/i.test(String(err && err.message)),
          `expected a worker-death error, got ${err && err.message}`,
        );
        return true;
      },
    );
    const firstStartedAt = handle.startedAt;
    assert.equal(handle.worker, null, 'the dead worker is released');
    assert.equal(handle.startPromise, null, 'the handle is respawnable, not stuck on a dead start');
    // The owner's existing lazy-respawn path: the next request re-enters start() and spawns a NEW
    // physical worker, so startedAt advances past the dead one's stamp.
    await client.request('ping', {}).catch(() => null);
    assert.ok(handle.startedAt > firstStartedAt, 'the owner spawned a fresh worker for the next request');
  } finally {
    await client.close();
  }
});

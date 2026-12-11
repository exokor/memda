'use strict';

// The "adoption metrics gate" and the
// crash-cap trip test. Exercises
// the actual on-disk crash log (lib/host-registry.js) + the pure crash-cap
// decision (lib/host-crash-cap.js) + the pure adoption-metrics rollup
// (lib/host-adoption-metrics.js) together, at the exact integration seam
// server.js's boot-reconcile pass uses -- without loading server.js itself
// (never done in this codebase; server.js is only exercised on a live /ctm-dev
// instance).

const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
// A source read built from a path goes through the logical-source reader;
// an unsplit file still reads as the plain file.
const readRepoSource = (absPath) => require('../tests/helpers/source-slice').readLogicalSource(
  path.relative(path.resolve(__dirname, '..', '..', '..'), absPath).split(path.sep).join('/'));

const { recordHostCrash, readHostCrashes } = require('../lib/host-registry');
const { isCrashCapTripped, CRASH_CAP_THRESHOLD } = require('../lib/host-crash-cap');
const { createHostAdoptionRollup } = require('../lib/host-adoption-metrics');
const { createSurvivingOwnerRecovery } = require('../lib/surviving-owner-recovery');
const { sampleProcessBirth } = require('../lib/process-birth');
// The prepared-create body
// moved out of server.js, so this fence drives the REAL extracted factory -- same admission
// bootstrap, same mutation-failing seams -- instead of vm-extracting a copy that no longer exists.
const { createPreparedSessionCreate } = require('../lib/session-create/prepared');

function tmpDataDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-host-adoption-gate-test-'));
}

describe('host-adoption-gate: crash cap', () => {
  it('is not tripped for fewer than the threshold', async () => {
    const dataDir = tmpDataDir();
    try {
      await recordHostCrash(dataDir, Date.now());
      const deaths = await readHostCrashes(dataDir);
      assert.ok(deaths.length < CRASH_CAP_THRESHOLD);
      assert.strictEqual(isCrashCapTripped(deaths, Date.now()), false);
    } finally {
      await fs.promises.rm(dataDir, { recursive: true, force: true });
    }
  });

  it('trips after exactly CRASH_CAP_THRESHOLD deaths inside the window (kill the host 3x/10min)', async () => {
    const dataDir = tmpDataDir();
    try {
      const now = Date.now();
      // Simulate "kill the host 3x in 10 min": three unexpected exits recorded
      // by three separate boots' session-host-manager instances sharing this
      // dataDir, spaced a couple minutes apart -- well inside the 10-min window.
      await recordHostCrash(dataDir, now - 8 * 60_000);
      await recordHostCrash(dataDir, now - 4 * 60_000);
      await recordHostCrash(dataDir, now - 30_000);
      const deaths = await readHostCrashes(dataDir);
      assert.strictEqual(deaths.length, CRASH_CAP_THRESHOLD);
      assert.strictEqual(isCrashCapTripped(deaths, now), true);
    } finally {
      await fs.promises.rm(dataDir, { recursive: true, force: true });
    }
  });

  it('does not trip once the deaths age out past the window (next boot after cooldown)', async () => {
    const dataDir = tmpDataDir();
    try {
      const longAgo = Date.now() - 60 * 60_000; // 1 hour ago, well outside the 10-min window
      await recordHostCrash(dataDir, longAgo);
      await recordHostCrash(dataDir, longAgo + 1000);
      await recordHostCrash(dataDir, longAgo + 2000);
      const deaths = await readHostCrashes(dataDir);
      assert.strictEqual(isCrashCapTripped(deaths, Date.now()), false);
    } finally {
      await fs.promises.rm(dataDir, { recursive: true, force: true });
    }
  });

  it('a tripped cap feeds recordCrashCapTripped so the metrics block reports it ("cap diagnostic present")', async () => {
    const dataDir = tmpDataDir();
    const rollup = createHostAdoptionRollup();
    try {
      const now = Date.now();
      await recordHostCrash(dataDir, now - 1000);
      await recordHostCrash(dataDir, now - 2000);
      await recordHostCrash(dataDir, now - 3000);
      const deaths = await readHostCrashes(dataDir);
      if (isCrashCapTripped(deaths, now)) rollup.recordCrashCapTripped(deaths.length);
      const summary = rollup.summary();
      assert.strictEqual(summary.crashCapTrippedThisBoot, true);
      assert.strictEqual(summary.crashCapDeathCount, 3);
    } finally {
      await fs.promises.rm(dataDir, { recursive: true, force: true });
    }
  });
});

describe('host-adoption-gate: adoption metrics block', () => {
  it('moves as a boot mixes adopted and revived outcomes', () => {
    const rollup = createHostAdoptionRollup();
    // A boot with 4 startup tasks: 2 adopt cleanly, 1 adopt-fails (dial error),
    // 1 adopt-fails (task-level miss) -- mirrors server.js's three call sites.
    rollup.recordOutcome('adopted', 40);
    rollup.recordOutcome('adopted', 60);
    rollup.recordOutcome('revived'); // dial error
    rollup.recordOutcome('revived'); // session-not-in-host-state

    const summary = rollup.summary();
    assert.strictEqual(summary.attempted, 4);
    assert.strictEqual(summary.adopted, 2);
    assert.strictEqual(summary.revived, 2);
    assert.ok(summary.p95ReattachMs > 0);
  });

  it('revived is only ever nonzero alongside an attempted count (no silent revives)', () => {
    const rollup = createHostAdoptionRollup();
    const before = rollup.summary();
    assert.strictEqual(before.revived, 0);
    assert.strictEqual(before.attempted, 0);
    rollup.recordOutcome('revived');
    const after = rollup.summary();
    assert.ok(after.revived > 0);
    assert.ok(after.attempted >= after.revived);
  });
});

describe('surviving-owner recovery: durable maintenance barrier', () => {
  it('compares raw and public startup rows without losing stable recipe fields', () => {
    const { recipeDigest } = require('../lib/recovery-evidence');
    const raw = { ctm_session_id: 'recipe-fixture', args: '["resume","thread"]', model_id: 'model-a', workspace_path: '/fixture/work', origin_instance_id: 'origin', status: 'running' };
    const publicRow = { ...raw, session_id: raw.ctm_session_id, args: ['resume', 'thread'], agent_session_id: null, claude_session_id: null, agent_project_dir: null, claude_project_dir: null };
    assert.strictEqual(recipeDigest(raw), recipeDigest(publicRow));
    assert.strictEqual(recipeDigest(raw), recipeDigest({ ...raw, ctm_pid: 123, ctm_instance_id: 'new-controller', current_owner_instance_id: 'new-owner', last_heartbeat: 'later' }));
    for (const key of ['model_id', 'workspace_path', 'origin_instance_id', 'status']) assert.notStrictEqual(recipeDigest(raw), recipeDigest({ ...raw, [key]: 'changed' }));
  });

  it('redials a closed evidence channel only after rechecking its host incarnation', async () => {
    const net = require('node:net');
    const { once } = require('node:events');
    const { encodeFrame, createFrameDecoder, FLOOR_VERSION } = require('../lib/host-control-protocol');
    const { ensureHostRegistryDir, resolveHostSocketPath, writeHostRecord } = require('../lib/host-registry');
    const { createRecoveryProductionAdapters } = require('../lib/recovery-production-adapters');
    const { recipeDigest } = require('../lib/recovery-evidence');
    const dataDir = tmpDataDir();
    await ensureHostRegistryDir(dataDir);
    const socketPath = resolveHostSocketPath(dataDir, 'evidence.sock').path;
    // A fixture host sample: the real python sampler can answer `unknown` past
    // its 2 s timeout under load, which made this redial check flaky. The
    // subject is that a redial re-samples the host, not the kernel reader.
    const host = { state: 'alive', pid: process.pid, uid: process.getuid(), birth: 'fixture-host', executable: process.execPath };
    const target = { pid: 101, birth: 'fixture-provider', uid: process.getuid(), executable: process.execPath, hostId: 'fixture-evidence', socketPath, host };
    const row = { session_id: 'logical-1' };
    target.recipeDigest = recipeDigest(row);
    let connections = 0, checkedHost = 0, firstClosed;
    const closed = new Promise((resolve) => { firstClosed = resolve; });
    const server = net.createServer((conn) => {
      const index = ++connections;
      if (index === 1) conn.once('close', firstClosed);
      const decoder = createFrameDecoder({ onFrame(frame) {
        if (frame.type !== 'hello') return;
        conn.write(encodeFrame({ type: 'state', floorVersion: FLOOR_VERSION, sessions: [{ sessionId: 'logical-1', pid: 101, phase: 'running' }] }), () => { if (index === 1) conn.end(); });
      }, onError: () => conn.destroy() });
      conn.on('data', (bytes) => decoder.push(bytes));
    });
    const listening = once(server, 'listening'); server.listen(socketPath); await listening;
    const adapters = createRecoveryProductionAdapters({ dataDir, bootId: 'fixture-reconnect', getTasks: () => [row], getSession: () => null, manager: { hosts: new Map() }, sampleProcess: async (pid) => {
      if (pid === target.pid) return { ...target, state: 'alive', nativeThreadId: 'thread-1' };
      checkedHost++; return pid === host.pid ? { ...host } : { state: 'unknown', pid };
    } });
    try {
      await writeHostRecord(dataDir, { hostId: target.hostId, pid: host.pid, kind: 'pool', socketPath, sessionIds: ['logical-1'], serverBootId: 'old' });
      const operation = { original: target, duplicate: { pid: 202 }, logicalSessionId: 'logical-1', nativeThreadId: 'thread-1' };
      assert.strictEqual((await adapters.probeHost(target, operation)).state, 'running');
      await closed;
      const before = checkedHost;
      assert.strictEqual((await adapters.probeHost(target, operation)).state, 'running');
      assert.strictEqual(connections, 2);
      assert.ok(checkedHost > before, 'redial repeated the kernel identity evidence');
    } finally {
      adapters.closeChannels();
      await new Promise((resolve) => server.close(resolve));
      await fs.promises.rm(dataDir, { recursive: true, force: true });
    }
  });

  it('protects an adopted pending host from redial-exhaustion exits and ordinary upgrade fallback', async () => {
    const { declareHostDead } = require('../lib/adopted-host-redial');
    const { handoffHost } = require('../lib/host-handoff-orchestrator');
    const adapter = { _hostId: 'protected-host', _adopted: true, closed: false, _emitExitOnce: () => assert.fail('must not synthesize provider exit') };
    const manager = { hosts: new Map([['target', adapter]]), isRecoveryProtectedHost: () => true,
      // A protected host must never reach the retire step either --
      // the early return happens before the record is read or the host is stopped.
      hostRecordForId: () => assert.fail('must not read a record for a protected host'),
      retireDeadHost: () => assert.fail('must not stop a protected host'),
      _removeHostRecordAsync: () => assert.fail('must retain record'), _unregister: () => assert.fail('must retain adapter') };
    assert.strictEqual(declareHostDead(manager, 'protected-host', 5), false);
    assert.strictEqual(adapter.closed, false);
    assert.deepStrictEqual(await handoffHost(manager, 'protected-host'), { ok: false, attempted: false, reason: 'owner-recovery-pending' });
  });

  it('keeps no-operation bootstrap admission unchanged after its read-only preflight', async () => {
    const { createSurvivingOwnerBootstrap } = require('../lib/surviving-owner-bootstrap');
    const dataDir = tmpDataDir();
    try {
      const bootstrap = createSurvivingOwnerBootstrap({ dataDir, bootId: 'empty-fixture', manager: { hosts: new Map() }, getTasks: () => assert.fail('no task read needed'), getSession: () => assert.fail('no aggregate read needed') });
      await bootstrap.ready;
      await bootstrap.beforeRestore();
      assert.strictEqual(bootstrap.protectsSession('unknown-session'), false);
      assert.doesNotThrow(() => bootstrap.assertAdmission('ordinary-session'));
      assert.strictEqual(bootstrap.protectsHost('ordinary-host'), false);
      assert.deepStrictEqual(await fs.promises.readdir(dataDir), []);
    } finally { await fs.promises.rm(dataDir, { recursive: true, force: true }); }
  });

  for (const legacy of [false, true]) it(`recovers through two real pooled hosts and preserves original children (legacy=${legacy})`, async () => {
    const { fork } = require('node:child_process');
    const { once } = require('node:events');
    const { waitFor } = require('../../../tools/wait-for');
    const { listHostRecords, writeHostRecord } = require('../lib/host-registry');
    const { createSessionHostManager } = require('../lib/session-host-manager');
    const { createRecoveryProductionAdapters } = require('../lib/recovery-production-adapters');
    const { recipeDigest, draftDigest } = require('../lib/recovery-evidence');
    const dataDir = await fs.promises.realpath(tmpDataDir());
    const nativeThreadId = '11111111-2222-4333-8444-555555555555';
    const lockDir = path.join(dataDir, 'thread-writer-locks');
    await fs.promises.mkdir(lockDir);
    const lockPath = path.join(lockDir, `${nativeThreadId}.lock`);
    await fs.promises.writeFile(lockPath, '', { mode: 0o600 });
    const backupPath = path.join(dataDir, 'draft-backup');
    await fs.promises.writeFile(backupPath, '{"draftFields":{}}', { mode: 0o600 });
    // The test runner's parent-death preload intentionally kills ordinary test
    // children. These explicitly tracked survivors must outlive this fixture
    // controller; keep the network/agent guards and clean up every survivor below.
    const survivorEnv = { ...process.env, NODE_OPTIONS: String(process.env.NODE_OPTIONS || '').split(/\s+/).filter((flag) => !/env-guard\.js$/.test(flag)).join(' ') };
    const controller = fork(path.join(__dirname, '..', 'tests', 'helpers', 'recovery-controller.js'), [], { execArgv: [], env: survivorEnv, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
    controller.stdout.resume();
    let childErrors = ''; controller.stderr.on('data', (data) => { childErrors += data; });
    const exited = once(controller, 'exit');
    const ready = once(controller, 'message');
    controller.send({ dataDir, lockPath, nativeThreadId, legacy });
    const manager = createSessionHostManager({ dataDir, usePool: true, serverBootId: 'fixture-new', logger: { log() {}, warn() {} } });
    const aggregates = new Map();
    const row = { session_id: 'target', cmd: process.execPath, args: ['resume', nativeThreadId], cwd: dataDir, type: 'pty', created_at: '2026-01-01' };
    const recipeBefore = JSON.stringify(row);
    let production, details;
    try {
      [details] = await Promise.race([ready, exited.then(() => { throw new Error(`fixture controller exited before ready: ${childErrors}`); })]);
      assert.strictEqual(details.type, 'ready', childErrors);
      const [original, sibling, duplicate, otherSibling] = await Promise.all(details.pids.map((pid) => sampleProcessBirth(pid)));
      const childBefore = await sampleProcessBirth(details.childPid);
      const oldController = await sampleProcessBirth(controller.pid);
      const originalRecord = details.records.find((record) => record.sessionIds.includes('sibling-0'));
      const duplicateRecord = details.records.find((record) => record.sessionIds.includes('sibling-1'));
      assert.notStrictEqual(originalRecord.socketPath, duplicateRecord.socketPath);
      // One live sibling is absent from every hint; another is falsely listed on both hosts.
      await writeHostRecord(dataDir, { ...originalRecord, sessionIds: ['target', 'sibling-1', 'stale-ghost'] });
      await writeHostRecord(dataDir, { ...duplicateRecord, sessionIds: ['target', 'sibling-1'] });
      const lock = await fs.promises.stat(lockPath);
      production = createRecoveryProductionAdapters({ dataDir, bootId: 'fixture-new', getTasks: () => [row], getSession: (id) => aggregates.get(id), manager });
      const recovery = createSurvivingOwnerRecovery({ dataDir, ...production });
      const selected = (process, record, host) => ({ ...process, hostId: record.hostId, socketPath: record.socketPath, host, recipeDigest: recipeDigest(row) });
      const staged = await recovery.stage({ logicalSessionId: 'target', nativeThreadId,
        original: selected(original, originalRecord, await sampleProcessBirth(originalRecord.pid)),
        duplicate: selected(duplicate, duplicateRecord, await sampleProcessBirth(duplicateRecord.pid)), expectedOldController: oldController,
        draft: { backupPath, revision: draftDigest({}, 'target'), digest: draftDigest({}, 'target') },
        writerWitness: { kind: 'operator-selected-original', provider: 'codex', nativeThreadId, codexHome: dataDir, lockFile: { dev: String(lock.dev), inode: String(lock.ino) }, holder: original },
      });
      const { createSurvivingOwnerBootstrap } = require('../lib/surviving-owner-bootstrap');
      const maintenance = createSurvivingOwnerBootstrap({ dataDir, bootId: 'fixture-new', getTasks: () => [row], getSession: (id) => aggregates.get(id), manager });
      await maintenance.ready;
      assert.strictEqual((await sampleProcessBirth(sibling.pid)).birth, sibling.birth, 'omitted sibling is actually running');
      for (const id of ['sibling-0', 'new-logical-id']) {
        assert.strictEqual(maintenance.protectsSession(id), true);
        assert.throws(() => maintenance.assertAdmission(id), /pending owner recovery/);
      }
      // A test-side deadline is a HANG GUARD, not a verdict -- so every phase here waits for
      // the recovery reply it asserts, and a `pending` hold is just another attempt. Every reason
      // `advance()` returns is retryable by construction (lib/surviving-owner-recovery.js
      // `advance()`), and both samplers this fixture drives FOR REAL are bounded external probes:
      // the writer witness is a 3 s lsof (lib/recovery-evidence.js) and the process sample a 2 s
      // python read (lib/process-birth.js) -- a loaded host times one out and answers the next
      // (that same 2 s sampler timeout is why the "redials a closed evidence channel" fixture above
      // injects its own sampler; pins this retry contract for the product).
      //
      // One sample is therefore never a verdict, but it is also never silent: the retry is bounded
      // in SAMPLES rather than seconds (one sample is one real read, so the bound does not move with
      // load), and a hold that survives that many identical samples is a sampler this host cannot
      // run at all -- missing-lsof case -- which is reported BY NAME with the sampler's own
      // detail, never left to the runner's anonymous post-test stall diagnostic.
      const HOLD_SAMPLES = 25;
      // `allowedHolds` (optional) keeps a phase's PATH assertion: a pending reason outside it is an
      // unexpected fixture hold and fails at once. The sampler-transient holds are always allowed --
      // they are the bounded external probes above answering `unknown` under load.
      const SAMPLER_HOLDS = ['preservation-evidence-unknown', 'old-controller-unverified', 'current-controller-unverified'];
      const bootstrapUntil = async (label, accepts, allowedHolds = null) => {
        let last = { status: 'pending', reason: 'no-sample' }, sameReason = 0;
        try {
          return await waitFor(async () => {
            const value = await recovery.bootstrap();
            if (allowedHolds && value.status === 'pending' && !accepts(value) && !allowedHolds.includes(value.reason) && !SAMPLER_HOLDS.includes(value.reason)) {
              throw new Error(`unexpected fixture recovery hold: ${value.reason}`);
            }
            sameReason = value.status === 'pending' && value.reason === last.reason ? sameReason + 1 : 0;
            last = value;
            if (sameReason >= HOLD_SAMPLES) throw new Error(`held ${value.reason}${value.detail ? ` (${value.detail})` : ''}`);
            return accepts(value) ? value : false;
          }, { intervalMs: 100, label });
        } catch (error) {
          throw new Error(`fixture recovery never reached ${label}: ${last.status} ${last.reason || ''}${last.detail ? ` (${last.detail})` : ''}`, { cause: error });
        }
      };
      const heldAlive = await bootstrapUntil('the old-controller-alive hold', (value) => value.status === 'pending' && value.reason === 'old-controller-alive');
      assert.strictEqual(heldAlive.reason, 'old-controller-alive');
      controller.send('restart'); await exited;
      const challenged = await bootstrapUntil('the preservation challenge', (value) => value.status === 'pending' && value.reason === 'awaiting-preservation');
      assert.strictEqual(challenged.reason, 'awaiting-preservation');
      await confirmRecovery(recovery, staged.operationId, dataDir);
      const result = await bootstrapUntil('ready-to-adopt', (value) => value.status === 'ready-to-adopt', ['duplicate-exit-unverified']);
      assert.strictEqual(result.operation.duplicateRetired, true);
      assert.strictEqual((await sampleProcessBirth(duplicate.pid)).state, 'dead');
      for (const prior of [original, sibling, otherSibling, childBefore]) assert.strictEqual((await sampleProcessBirth(prior.pid)).birth, prior.birth);
      const records = await listHostRecords(dataDir);
      const surviving = [];
      for (const record of records) if ((await sampleProcessBirth(record.pid)).state === 'alive') surviving.push(record);
      assert.deepStrictEqual(surviving.find((record) => record.hostId === originalRecord.hostId).sessionIds.sort(), ['sibling-0', 'target']);
      assert.strictEqual(surviving.filter((record) => record.sessionIds.includes('target')).length, 1);
      for (const record of surviving.reverse()) {
        const adopted = await manager.adoptHost({ record });
        for (const [id, { adapter }] of adopted.adapters) aggregates.set(id, { pid: adapter.pid, ptyProcess: adapter });
      }
      const completed = await bootstrapUntil('the completed stage', (value) => value.status === 'completed');
      assert.strictEqual(completed.status, 'completed', completed.reason);
      await maintenance.afterAdopt();
      for (const id of ['sibling-0', 'new-logical-id']) {
        assert.strictEqual(maintenance.protectsSession(id), false);
        assert.doesNotThrow(() => maintenance.assertAdmission(id));
      }
      assert.strictEqual(aggregates.get('target').pid, original.pid);
      assert.strictEqual(JSON.stringify(row), recipeBefore);
      assert.strictEqual((await recovery.bootstrap()).status, 'idle');
    } finally {
      if (controller.exitCode === null) { controller.send('restart'); await exited; }
      production?.closeChannels();
      for (const record of await listHostRecords(dataDir)) {
        if ((await sampleProcessBirth(record.pid)).state !== 'alive') continue;
        try { await manager.adoptHost({ record }); }
        catch (error) { process.stderr.write(`fixture cleanup adopt failed: ${error.message}\n`); }
      }
      // An adopted host is a FOREIGN process -- `adoptHost` gives it a synthetic `_child`
      // kill handle, not a real ChildProcess -- so its pid is the only handle to its death.
      // Collect them before `terminateAll()` clears `hosts`.
      const adoptedHostPids = [...new Set([...manager.hosts.values()].map((host) => host?.hostPid).filter(Boolean))];
      // `terminateAll()` resolves only after the manager's own registry writes settle
      // (lib/session-host-manager.js `_drainRegistryOps`, its first and last statement).
      await manager.terminateAll();
      // Removing `dataDir` is only safe once every terminated host process has really
      // exited: each one's self-truth watchdog writes `<dataDir>/session-hosts/<hostId>-stall.json`
      // (plus its `.tmp`) from a worker thread: lib/host-self-truth-watchdog.js ->
      // workers/watchdog-worker.js `writeStallFile()`. `terminateAll()` SIGTERMs those
      // hosts and returns without waiting for their exit, and `waitFor` here is the same
      // process-death signal the recovered-child check below uses.
      await waitFor(async () => (await Promise.all(adoptedHostPids.map((pid) => sampleProcessBirth(pid))))
        .every((sample) => sample.state !== 'alive'), { label: 'adopted host exit' });
      if (details?.childPid && (await sampleProcessBirth(details.childPid)).state === 'alive') {
        process.kill(details.childPid, 'SIGTERM');
        // A still-exiting child writes into session-hosts/; removing dataDir first races it (ENOTEMPTY).
        await waitFor(async () => (await sampleProcessBirth(details.childPid)).state !== 'alive', { label: 'recovered child exit' });
      }
      await fs.promises.rm(dataDir, { recursive: true, force: true });
    }
  });

  it('samples a real child incarnation and proves absence only after its exit', async () => {
    const { spawn } = require('node:child_process');
    const { once } = require('node:events');
    const child = spawn(process.execPath, ['-e', 'process.send("ready"); process.on("message", () => process.exit(0));'], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
    const exit = once(child, 'exit');
    try {
      await once(child, 'message');
      const sampled = await sampleProcessBirth(child.pid);
      assert.strictEqual(sampled.state, 'alive');
      assert.strictEqual(sampled.pid, child.pid);
      assert.strictEqual(sampled.uid, process.getuid());
      assert.match(sampled.birth, /^(darwin|linux):/);
      assert.strictEqual((await sampleProcessBirth(child.pid)).birth, sampled.birth);
      child.send('exit'); await exit;
      assert.strictEqual((await sampleProcessBirth(child.pid)).state, 'dead');
    } finally { if (child.exitCode === null) { child.kill(); await exit; } }
  });
  function stagedOperation() {
    return {
      logicalSessionId: 'logical-1',
      nativeThreadId: 'thread-1',
      original: { hostId: 'original-host', pid: 101, birth: 'boot:101', recipeDigest: 'a'.repeat(64), uid: process.getuid(), executable: process.execPath, socketPath: '/tmp/original.sock', host: { pid: 301, birth: 'boot:301', uid: process.getuid(), executable: process.execPath } },
      duplicate: { hostId: 'duplicate-host', pid: 202, birth: 'boot:202', recipeDigest: 'a'.repeat(64), uid: process.getuid(), executable: process.execPath, socketPath: '/tmp/duplicate.sock', host: { pid: 302, birth: 'boot:302', uid: process.getuid(), executable: process.execPath } },
      draft: { revision: 'draft-1', digest: require('../lib/recovery-evidence').draftDigest({}, 'logical-1'), backupPath: '/tmp/private-draft.json' },
      writerWitness: { kind: 'operator-selected-original', provider: 'codex', nativeThreadId: 'thread-1', codexHome: '/tmp/codex-fixture', lockFile: { dev: '1', inode: '2' }, holder: { pid: 101, birth: 'boot:101', uid: process.getuid(), executable: process.execPath } },
      expectedOldController: { pid: 9, birth: 'boot:9', uid: process.getuid(), executable: process.execPath },
    };
  }

  async function confirmRecovery(recovery, operationId, dataDir, draftFields = {}) {
    const operation = await recovery.status(operationId);
    const preservationPath = path.join(dataDir, 'fresh-preservation');
    await fs.promises.writeFile(preservationPath, JSON.stringify({ draftFields }), { mode: 0o600 });
    return recovery.confirm(operationId, {
      operationId, fenceNonce: operation.fenceNonce, controllerIdentity: operation.controllerIdentity,
      revision: operation.draft.revision, digest: operation.draft.digest, preservationPath,
      observedRoute: { logicalSessionId: operation.logicalSessionId, nativeThreadId: operation.nativeThreadId,
        pid: operation.duplicate.pid, birth: operation.duplicate.birth, hostId: operation.duplicate.hostId },
    });
  }

  it('rejects changed fresh draft content instead of accepting its old digest label', async () => {
    const dataDir = tmpDataDir(), state = { alive: true, signals: [] };
    try {
      const recovery = createSurvivingOwnerRecovery({ dataDir, ...deterministicAdapters(state) });
      const staged = await recovery.stage(stagedOperation());
      await recovery.bootstrap();
      await assert.rejects(confirmRecovery(recovery, staged.operationId, dataDir, { _terminalInputDraft: { text: 'new unsent draft' } }), /content changed/);
      assert.strictEqual((await recovery.bootstrap()).reason, 'awaiting-preservation');
      assert.deepStrictEqual(state.signals, []);
    } finally { await fs.promises.rm(dataDir, { recursive: true, force: true }); }
  });

  it('rejects invalid process/schema targets before publishing a durable operation', async () => {
    const dataDir = tmpDataDir(), state = { alive: true, signals: [] };
    try {
      const recovery = createSurvivingOwnerRecovery({ dataDir, ...deterministicAdapters(state) });
      for (const mutate of [
        (input) => { input.original.pid = -1; },
        (input) => { input.duplicate.pid = input.original.pid; },
        (input) => { input.original.uid = process.getuid() + 1; },
        (input) => { input.original.recipeDigest = 'not-a-digest'; },
        (input) => { input.duplicate.socketPath = 'relative.sock'; },
      ]) {
        const input = stagedOperation(); mutate(input);
        await assert.rejects(recovery.stage(input), /invalid|distinct/);
      }
      assert.strictEqual((await recovery.bootstrap()).status, 'idle');
      assert.deepStrictEqual(state.signals, []);
    } finally { await fs.promises.rm(dataDir, { recursive: true, force: true }); }
  });

  it('reads private evidence with regular-file, symlink and size boundaries', async () => {
    const { readPrivateJson, readRecoveryHostRecords } = require('../lib/recovery-private-file');
    const dataDir = tmpDataDir();
    try {
      const file = path.join(dataDir, 'evidence'), link = path.join(dataDir, 'link');
      await fs.promises.writeFile(file, '{"safe":true}', { mode: 0o600 });
      assert.deepStrictEqual(await readPrivateJson(file), { safe: true });
      await fs.promises.symlink(file, link);
      await assert.rejects(readPrivateJson(link));
      await assert.rejects(readPrivateJson(file, { maxBytes: 4 }), /unsafe/);
      await fs.promises.chmod(file, 0o644);
      await assert.rejects(readPrivateJson(file), /unsafe/);
      const registry = path.join(dataDir, 'session-hosts');
      await fs.promises.mkdir(registry, { mode: 0o700 });
      const malformed = path.join(registry, 'preserve-me.json');
      await fs.promises.writeFile(malformed, '{broken', { mode: 0o600 });
      await assert.rejects(readRecoveryHostRecords(dataDir));
      assert.strictEqual(await fs.promises.readFile(malformed, 'utf8'), '{broken');
    } finally { await fs.promises.rm(dataDir, { recursive: true, force: true }); }
  });

  function deterministicAdapters(state) {
    return {
      controllerIdentity: { state: 'alive', pid: state.controllerPid || 10, birth: `boot:${state.controllerPid || 10}` },
      verifyEvidence: async () => state.evidence !== false,
      sampleProcess: async (pid) => pid === 9 || (pid === 202 && !state.alive) ? { state: 'dead', pid } : { state: 'alive', pid, birth: pid === 202 && state.reused ? 'reused' : `boot:${pid}` },
      probeHost: async (host) => ({ state: 'running', ...host, logicalSessionId: 'logical-1', nativeThreadId: state.wrongThread && host.pid === 202 ? 'wrong-thread' : 'thread-1', viewport: { contractVersion: 2, seedProvenance: state.seedOnly ? 'seed-only' : 'live', liveBytesSinceSeed: 1, writesPending: false, readinessText: state.accepted ? 'Ready for input' : 'This conversation is open in another app\nClose it there and press R to continue here.' } }),
      shutdownDuplicate: async (target) => { state.signals.push(target); }, refreshHost: async () => {},
      verifyAdoption: async () => ({ adopted: state.adopted === true, pid: 101, birth: 'boot:101', hostId: 'original-host', recipeDigest: 'a'.repeat(64) }),
    };
  }

  it('rejects create, revive and input before generation, recipe or queue mutations', async () => {
    const vm = require('node:vm');
    const { extractFunctionSource } = require('../tests/helpers/source-slice');
    const { createSurvivingOwnerBootstrap } = require('../lib/surviving-owner-bootstrap');
    const resumeApi = require('../lib/api/resume-from-store');
    const dataDir = tmpDataDir(), state = { alive: true, signals: [] };
    const recipe = { args: ['resume', 'thread-1'], draft: 'R', queue: ['unsent'] };
    const before = JSON.stringify(recipe), replies = [];
    let mutations = 0;
    const mutate = () => { mutations++; throw new Error('mutation must not be reached'); };
    try {
      const staging = createSurvivingOwnerRecovery({ dataDir, ...deterministicAdapters(state) });
      const input = stagedOperation(); input.expectedOldController = await sampleProcessBirth(process.pid);
      await staging.stage(input);
      const bootstrap = createSurvivingOwnerBootstrap({ dataDir, bootId: 'admission-fixture', manager: { hosts: new Map() }, getTasks: mutate, getSession: mutate, send: (ws, reply) => replies.push(reply) });
      await bootstrap.ready;
      const source = readRepoSource(path.join(__dirname, '..', 'server.js'))
        + '\n' + readRepoSource(path.join(__dirname, '..', 'lib', 'api', 'remote-sessions.js')) // shard
        // Shard: the terminal-input-prepared cluster moved VERBATIM out of server.js into
        // lib/terminal-input-prepared.js; its bodies read server.js bindings as `_deps.<name>`,
        // which the `sandbox._deps = sandbox` self-reference below already resolves.
        + '\n' + readRepoSource(path.join(__dirname, '..', 'lib', 'terminal-input-prepared.js')); // shard
      const sandbox = {
        _ownerRecovery: bootstrap, _launchPlanCoordinator: { reserveGeneration: mutate }, sessionCreateIdentity: { prepareCreate: mutate }, sessions: { get: mutate },
        // submitPromptToSession answers the refused composer with its status frame (no Root admission).
        agentSessionKernel: { normalizeClientMessageId: (value) => String(value || '').trim() },
        _sendWsJsonBounded: (_ws, frame) => replies.push(frame),
      };
      sandbox._deps = sandbox; // shard: bodies moved to lib/api/remote-sessions.js read their server.js deps as `_deps.<name>`
      const load = (name) => vm.runInNewContext(`(${extractFunctionSource(source, name).text})`, sandbox);
      const imageAttemptSource = await fs.promises.readFile(path.join(__dirname, '..', 'lib', 'image-draft-attempt-delivery.js'), 'utf8');
      const loadImageAttempt = () => vm.runInNewContext(`(${extractFunctionSource(imageAttemptSource, '_deliverImageDraftAttempt').text})`, sandbox);
      const preparedCreate = createPreparedSessionCreate({
        _ownerRecovery: bootstrap,
        _launchPlanCoordinator: { reserveGeneration: mutate },
        // A session LOOKUP must never happen for a refused owner-recovery admission -- neither before
        // the UUID/allocation steps nor after them.
        getSession: mutate,
        crypto: { randomUUID: mutate },
      });
      const ws = { readyState: 1 };
      for (const id of ['logical-1', 'omitted-live-sibling', 'new-logical-id']) {
        const message = { id, args: ['resume', 'unrelated-thread'], data: 'never deliver', clientMessageId: 'new-input' };
        assert.strictEqual(bootstrap.protectsSession(id), true);
        for (const name of ['handleCreatePrepared', 'handleCreate']) {
          const call = name === 'handleCreatePrepared' ? preparedCreate : load(name);
          assert.strictEqual(await call(ws, message), null);
          assert.strictEqual(await call(ws, { ...message, id: 'another-tab' }), null, 'same native thread is fenced across logical IDs');
        }
        for (const name of ['_startDeferredRestoreSession', '_startDeferredRestoreSessionAttempt', '_startDeferredRestoreSessionNow']) assert.strictEqual(await load(name)({ id: message.id, _restoreDeferred: true, _restoreTask: recipe }), false);
        assert.strictEqual(await load('handleResumeRetry')(ws, message), false);
        for (const name of ['handleInput', '_handleInputPrepared']) assert.strictEqual((await load(name)(ws, message)).code, 'owner_recovery_pending');
        assert.strictEqual((await load('submitPromptToSession')(ws, message.id, message.data)).status, 'blocked');
        assert.strictEqual(load('_injectSessionInterrupt')({ id: message.id }).status, 'blocked');
        for (const name of ['handleKill', 'handleKillAsync', 'handleAttachImage', 'handleAttachImageReference', 'handleImageDeliverNow']) assert.strictEqual(await load(name)(ws, message), null);
        await assert.rejects(load('_sendRemoteTerminalSubmission')({}, message.id, message.data), (error) => error.code === 'OWNER_RECOVERY_PENDING');
        await assert.rejects(loadImageAttempt()(message.id, 'attachment', 'attempt'), (error) => error.code === 'OWNER_RECOVERY_PENDING');
        for (const handler of [resumeApi.handleResumeFromStore, resumeApi.handleRestoreTranscript]) {
          let status;
          await handler({}, {}, { readJsonRequestBody: async () => ({ ctmSessionId: message.id }), recoveryAdmission: bootstrap.admissionResult, db: { getSessionIdentity: mutate }, sendJsonResponse: (res, code) => { status = code; } });
          assert.strictEqual(status, 409);
        }
      }
      assert.ok(replies.every((reply) => reply.code === 'owner_recovery_pending'));
      assert.strictEqual(mutations, 0);
      assert.strictEqual(JSON.stringify(recipe), before);
      assert.deepStrictEqual(state.signals, []);
    } finally { await fs.promises.rm(dataDir, { recursive: true, force: true }); }
  });

  for (const changed of ['reused', 'wrongThread', 'accepted', 'seedOnly', 'evidence']) it(`refuses changed ${changed} proof without any retirement`, async () => {
    const dataDir = tmpDataDir();
    const state = { alive: true, signals: [] };
    try {
      const recovery = createSurvivingOwnerRecovery({ dataDir, ...deterministicAdapters(state) });
      const staged = await recovery.stage(stagedOperation());
      await recovery.bootstrap(); await confirmRecovery(recovery, staged.operationId, dataDir);
      state[changed] = changed === 'evidence' ? false : true;
      assert.strictEqual((await recovery.bootstrap()).status, 'pending');
      assert.deepStrictEqual(state.signals, []);
    } finally { await fs.promises.rm(dataDir, { recursive: true, force: true }); }
  });

  it('keeps premature ACK pending and replays confirmed exit without signaling twice', async () => {
    const dataDir = tmpDataDir();
    const state = { alive: true, signals: [] };
    try {
      const recovery = createSurvivingOwnerRecovery({ dataDir, ...deterministicAdapters(state) });
      const staged = await recovery.stage(stagedOperation());
      await recovery.bootstrap(); await confirmRecovery(recovery, staged.operationId, dataDir);
      assert.strictEqual((await recovery.bootstrap()).reason, 'duplicate-exit-unverified');
      assert.strictEqual((await recovery.bootstrap()).reason, 'duplicate-exit-unverified');
      assert.strictEqual(state.signals.length, 1);
      assert.strictEqual(state.signals[0].pid, 202);
      // Crash after the signal, before the lifecycle writer observed death.
      state.alive = false; state.controllerPid = 11;
      const replay = createSurvivingOwnerRecovery({ dataDir, ...deterministicAdapters(state) });
      assert.strictEqual((await replay.bootstrap()).reason, 'awaiting-preservation');
      await confirmRecovery(replay, staged.operationId, dataDir);
      assert.strictEqual((await replay.bootstrap()).status, 'ready-to-adopt');
      state.adopted = true;
      assert.strictEqual((await replay.bootstrap()).status, 'completed');
      assert.strictEqual(state.signals.length, 1);
    } finally { await fs.promises.rm(dataDir, { recursive: true, force: true }); }
  });

  it('retains one preservation challenge across polls and never rewrites lifecycle state from confirm', async () => {
    const dataDir = tmpDataDir();
    try {
      const recovery = createSurvivingOwnerRecovery({ controllerIdentity: { state: 'alive', pid: 10, birth: 'boot:10' }, verifyEvidence: async () => true, dataDir,
        sampleProcess: async (pid) => ({ state: 'dead', pid }),
        probeHost: async () => ({ state: 'unknown' }), shutdownDuplicate: async () => assert.fail('no signal'),
        refreshHost: async () => {}, verifyAdoption: async () => ({ adopted: false }) });
      const staged = await recovery.stage(stagedOperation());
      const first = await recovery.bootstrap();
      const second = await recovery.bootstrap();
      assert.strictEqual(first.operation.fenceNonce, second.operation.fenceNonce);
      const filename = require('../lib/surviving-owner-recovery').operationPath(dataDir, staged.operationId);
      const before = await fs.promises.readFile(filename, 'utf8');
      await confirmRecovery(recovery, staged.operationId, dataDir);
      assert.strictEqual(await fs.promises.readFile(filename, 'utf8'), before);
    } finally { await fs.promises.rm(dataDir, { recursive: true, force: true }); }
  });

  it('refuses an operation directory symlink without chmoding its target', async () => {
    const dataDir = tmpDataDir(), outside = tmpDataDir();
    try {
      await fs.promises.chmod(outside, 0o755);
      await fs.promises.symlink(outside, path.join(dataDir, 'surviving-owner-recovery'));
      const recovery = createSurvivingOwnerRecovery({ controllerIdentity: { state: 'alive', pid: 10, birth: 'boot:10' }, verifyEvidence: async () => true, dataDir,
        sampleProcess: async () => ({ state: 'unknown' }), probeHost: async () => ({ state: 'unknown' }),
        shutdownDuplicate: async () => assert.fail('no signal'), refreshHost: async () => {}, verifyAdoption: async () => ({ adopted: false }) });
      await assert.rejects(recovery.stage(stagedOperation()), /directory/);
      assert.strictEqual((await fs.promises.stat(outside)).mode & 0o777, 0o755);
    } finally { await fs.promises.rm(dataDir, { recursive: true, force: true }); await fs.promises.rm(outside, { recursive: true, force: true }); }
  });

  it('holds admission and sends no signal while the expected old controller is still alive', async () => {
    const dataDir = tmpDataDir();
    const signals = [];
    try {
      const recovery = createSurvivingOwnerRecovery({ controllerIdentity: { state: 'alive', pid: 10, birth: 'boot:10' }, verifyEvidence: async () => true, dataDir, sampleProcess: async (pid) => (
        pid === 9 ? { state: 'alive', pid, birth: 'boot:9' } : { state: 'alive', pid, birth: `boot:${pid}` }
      ), shutdownDuplicate: async (target) => { signals.push(target); }, probeHost: async () => ({ state: 'unknown' }), refreshHost: async () => {}, verifyAdoption: async () => ({ adopted: false }) });
      const staged = await recovery.stage(stagedOperation());
      const result = await recovery.bootstrap();
      assert.strictEqual(result.status, 'pending');
      assert.strictEqual(result.reason, 'old-controller-alive');
      assert.deepStrictEqual(signals, []);
      assert.strictEqual((await recovery.status(staged.operationId)).stage, 'staged');
    } finally { await fs.promises.rm(dataDir, { recursive: true, force: true }); }
  });

  it('requires a fresh matching preservation receipt before stopping only the verified duplicate', async () => {
    const dataDir = tmpDataDir();
    const signals = [];
    let duplicateAlive = true;
    try {
      const recovery = createSurvivingOwnerRecovery({ controllerIdentity: { state: 'alive', pid: 10, birth: 'boot:10' }, verifyEvidence: async () => true,
        dataDir,
        sampleProcess: async (pid) => {
          if (pid === 9) return { state: 'dead', pid, birth: 'boot:9' };
          if (pid === 202) return duplicateAlive ? { state: 'alive', pid, birth: 'boot:202' } : { state: 'dead', pid, birth: 'boot:202' };
          return { state: 'alive', pid, birth: 'boot:101' };
        },
        probeHost: async (host) => ({ state: 'running', hostId: host.hostId, pid: host.pid, birth: host.birth, logicalSessionId: 'logical-1', nativeThreadId: 'thread-1', recipeDigest: 'a'.repeat(64), viewport: host.hostId === 'duplicate-host' ? { contractVersion: 2, seedProvenance: 'live', liveBytesSinceSeed: 1, writesPending: false, readinessText: 'This conversation is open in another app\nClose it there and press R to continue here.' } : undefined }),
        shutdownDuplicate: async (target) => { signals.push(target); duplicateAlive = false; },
        refreshHost: async () => {},
        verifyAdoption: async () => ({ adopted: true, pid: 101, birth: 'boot:101', hostId: 'original-host', recipeDigest: 'a'.repeat(64) }),
      });
      const staged = await recovery.stage(stagedOperation());
      await recovery.bootstrap();
      assert.strictEqual((await recovery.status(staged.operationId)).stage, 'awaiting-preservation');
      await confirmRecovery(recovery, staged.operationId, dataDir);
      const completed = await recovery.bootstrap();
      assert.strictEqual(completed.status, 'completed');
      assert.deepStrictEqual(signals, [{ hostId: 'duplicate-host', pid: 202, birth: 'boot:202', sessionId: 'logical-1' }]);
    } finally { await fs.promises.rm(dataDir, { recursive: true, force: true }); }
  });

  it('keeps the gate pending without a signal when a duplicate PID was reused or its thread differs', async () => {
    const dataDir = tmpDataDir();
    const signals = [];
    try {
      const recovery = createSurvivingOwnerRecovery({ controllerIdentity: { state: 'alive', pid: 10, birth: 'boot:10' }, verifyEvidence: async () => true,
        dataDir,
        sampleProcess: async (pid) => pid === 9 ? { state: 'dead', pid, birth: 'boot:9' } : { state: 'alive', pid, birth: pid === 202 ? 'different-birth' : 'boot:101' },
        probeHost: async (host) => ({ state: 'running', hostId: host.hostId, pid: host.pid, birth: host.birth, logicalSessionId: 'logical-1', nativeThreadId: host.hostId === 'duplicate-host' ? 'wrong-thread' : 'thread-1', recipeDigest: 'a'.repeat(64) }),
        shutdownDuplicate: async (target) => signals.push(target), refreshHost: async () => {}, verifyAdoption: async () => ({ adopted: false }),
      });
      const staged = await recovery.stage(stagedOperation());
      await recovery.bootstrap();
      await confirmRecovery(recovery, staged.operationId, dataDir);
      const result = await recovery.bootstrap();
      assert.strictEqual(result.status, 'pending');
      assert.strictEqual(result.reason, 'duplicate-unverified');
      assert.deepStrictEqual(signals, []);
    } finally { await fs.promises.rm(dataDir, { recursive: true, force: true }); }
  });

  // The retirement intent may only be committed after every fallible evidence
  // check, and a sampler that cannot answer is `unknown` (a retryable hold),
  // never "the evidence changed".
  function evidenceAdapters(state, verifyEvidence) {
    // Same stubs as "requires a fresh matching preservation receipt before
    // stopping only the verified duplicate" above; only verifyEvidence varies.
    return {
      controllerIdentity: { state: 'alive', pid: 10, birth: 'boot:10' },
      verifyEvidence,
      dataDir: state.dataDir,
      sampleProcess: async (pid) => {
        if (pid === 9) return { state: 'dead', pid, birth: 'boot:9' };
        if (pid === 202) return state.duplicateAlive ? { state: 'alive', pid, birth: 'boot:202' } : { state: 'dead', pid, birth: 'boot:202' };
        return { state: 'alive', pid, birth: 'boot:101' };
      },
      probeHost: async (host) => ({ state: 'running', hostId: host.hostId, pid: host.pid, birth: host.birth, logicalSessionId: 'logical-1', nativeThreadId: 'thread-1', recipeDigest: 'a'.repeat(64), viewport: host.hostId === 'duplicate-host' ? { contractVersion: 2, seedProvenance: 'live', liveBytesSinceSeed: 1, writesPending: false, readinessText: 'This conversation is open in another app\nClose it there and press R to continue here.' } : undefined }),
      shutdownDuplicate: async (target) => { state.signals.push(target); state.duplicateAlive = false; },
      refreshHost: async () => {},
      verifyAdoption: async () => ({ adopted: true, pid: 101, birth: 'boot:101', hostId: 'original-host', recipeDigest: 'a'.repeat(64) }),
    };
  }

  it('re-checks preservation evidence immediately before persisting the retiring intent', async () => {
    const dataDir = tmpDataDir();
    const state = { dataDir, duplicateAlive: true, signals: [] };
    let calls = 0, failAtCall = 2;
    try {
      const recovery = createSurvivingOwnerRecovery(evidenceAdapters(state, async () => { calls++; return calls !== failAtCall; }));
      const staged = await recovery.stage(stagedOperation());
      await recovery.bootstrap();
      await confirmRecovery(recovery, staged.operationId, dataDir);
      const held = await recovery.bootstrap();
      assert.strictEqual(held.status, 'pending');
      assert.strictEqual(held.reason, 'preservation-evidence-changed');
      assert.strictEqual(calls, 2, 'the second check runs after the duplicate was probed and before any intent');
      assert.notStrictEqual((await recovery.status(staged.operationId)).stage, 'retiring');
      assert.deepStrictEqual(state.signals, []);
      failAtCall = null;
      const completed = await recovery.bootstrap();
      assert.strictEqual(completed.status, 'completed');
      assert.deepStrictEqual(state.signals, [{ hostId: 'duplicate-host', pid: 202, birth: 'boot:202', sessionId: 'logical-1' }]);
    } finally { await fs.promises.rm(dataDir, { recursive: true, force: true }); }
  });

  it('holds as preservation-evidence-unknown when the writer witness sampler cannot answer', async () => {
    const dataDir = tmpDataDir();
    const state = { dataDir, duplicateAlive: true, signals: [] };
    let unknown = true;
    try {
      const recovery = createSurvivingOwnerRecovery(evidenceAdapters(state, async () => {
        if (unknown) { unknown = false; throw Object.assign(new Error('x'), { code: 'RECOVERY_EVIDENCE_UNKNOWN' }); }
        return true;
      }));
      const staged = await recovery.stage(stagedOperation());
      await recovery.bootstrap();
      await confirmRecovery(recovery, staged.operationId, dataDir);
      const held = await recovery.bootstrap();
      assert.strictEqual(held.status, 'pending');
      assert.strictEqual(held.reason, 'preservation-evidence-unknown');
      assert.strictEqual(held.detail, 'x');
      assert.notStrictEqual((await recovery.status(staged.operationId)).stage, 'retiring');
      assert.deepStrictEqual(state.signals, []);
      const completed = await recovery.bootstrap();
      assert.strictEqual(completed.status, 'completed');
      assert.strictEqual(state.signals.length, 1);
    } finally { await fs.promises.rm(dataDir, { recursive: true, force: true }); }
  });

  it('still rejects bootstrap() for a non-evidence failure', async () => {
    const dataDir = tmpDataDir();
    const state = { dataDir, duplicateAlive: true, signals: [] };
    try {
      const recovery = createSurvivingOwnerRecovery(evidenceAdapters(state, async () => { throw Object.assign(new Error('other failure'), { code: 'SOMETHING_ELSE' }); }));
      const staged = await recovery.stage(stagedOperation());
      await recovery.bootstrap();
      await confirmRecovery(recovery, staged.operationId, dataDir);
      await assert.rejects(recovery.bootstrap(), /other failure/);
      assert.deepStrictEqual(state.signals, []);
    } finally { await fs.promises.rm(dataDir, { recursive: true, force: true }); }
  });

  it('separates an unavailable lsof sampler from a real writer change', async () => {
    const { verifyWriterWitness } = require('../lib/recovery-evidence');
    const codexHome = await fs.promises.realpath(tmpDataDir());
    const nativeThreadId = '11111111-2222-4333-8444-555555555555';
    try {
      // The witness is a security evidence source: it runs the system lsof from a fixed
      // absolute path (never a PATH lookup) and must work off macOS too, where lsof is at
      // /usr/bin/lsof rather than /usr/sbin/lsof. A Linux host with no macOS path made the
      // sampler ENOENT, which read as `unknown` and held recovery forever.
      const lockDir = path.join(codexHome, 'thread-writer-locks');
      await fs.promises.mkdir(lockDir);
      const lockPath = path.join(lockDir, `${nativeThreadId}.lock`);
      await fs.promises.writeFile(lockPath, '', { mode: 0o600 });
      const lock = await fs.promises.lstat(lockPath);
      const identity = { pid: process.pid, birth: 'boot:lock', uid: process.getuid(), executable: process.execPath };
      const operation = {
        nativeThreadId, original: identity,
        writerWitness: { kind: 'operator-selected-original', provider: 'codex', nativeThreadId, codexHome, lockFile: { dev: String(lock.dev), inode: String(lock.ino) }, holder: identity },
      };
      // The nth probe is answered by the nth entry, and every attempt is recorded, so a case
      // can assert WHICH binaries were tried -- not just the returned value. An attempt past
      // the last entry repeats it instead of throwing, so the recorded attempts still name a
      // wrongly-bypassed probe.
      const enoent = () => Object.assign(new Error('spawn lsof ENOENT'), { code: 'ENOENT' });
      const probe = (...answers) => {
        const attempts = [];
        const result = verifyWriterWitness(operation, { execFileImpl: (file, args, options, callback) => {
          const [error, stdout] = answers[Math.min(attempts.length, answers.length - 1)];
          attempts.push({ file, args, options });
          callback(error, stdout);
        } });
        return { attempts, result, files: () => attempts.map((attempt) => attempt.file) };
      };

      // The macOS path is absent: the Linux install location answers instead, and every probe
      // was still an absolute path with this operation's exact arguments.
      const fallback = probe([enoent(), ''], [null, `p${process.pid}\nf3\nf4\n`]);
      assert.strictEqual(await fallback.result, true);
      assert.deepStrictEqual(fallback.files(), ['/usr/sbin/lsof', '/usr/bin/lsof']);
      for (const attempt of fallback.attempts) {
        assert.ok(path.isAbsolute(attempt.file), `lsof must never be resolved through PATH: ${attempt.file}`);
        assert.deepStrictEqual(attempt.args, ['-nP', '-Fpf', '--', lockPath]);
        assert.strictEqual(attempt.options.timeout, 3000);
      }

      // No holder (exit 1, empty stdout) is a real writer change, decided by the first
      // candidate that ran: no second binary is consulted.
      const changed = probe([Object.assign(new Error('exit 1'), { code: 1 }), '']);
      assert.strictEqual(await changed.result, false);
      assert.deepStrictEqual(changed.files(), ['/usr/sbin/lsof']);

      // Only the exact-one-holder shape passes: a different pid, a repeated pid block and a
      // two-holder listing are each not the selected writer (the extra `f` descriptor lines
      // above are still that one holder).
      assert.strictEqual(await probe([null, `p${process.pid + 1}\nf3\n`]).result, false);
      assert.strictEqual(await probe([null, `p${process.pid}\np${process.pid}\n`]).result, false);
      assert.strictEqual(await probe([null, `p${process.pid}\np${process.pid + 1}\n`]).result, false);

      // A sampler that ran and failed is `unknown` (a hold), never "the writer changed" --
      // and a non-ENOENT refusal must not be bypassed by trying another binary.
      const killed = probe([Object.assign(new Error('killed'), { killed: true, signal: 'SIGTERM', code: null }), '']);
      const unavailable = await killed.result.then(() => null, (error) => error);
      assert.ok(unavailable, 'a sampler failure must not resolve');
      assert.strictEqual(unavailable.code, 'RECOVERY_EVIDENCE_UNKNOWN');
      assert.match(unavailable.message, /lsof/);
      assert.deepStrictEqual(killed.files(), ['/usr/sbin/lsof']);

      // No lsof at any trusted location is still `unknown` (a hold), never "changed".
      const missing = probe([enoent(), ''], [enoent(), '']);
      const absent = await missing.result.then(() => null, (error) => error);
      assert.ok(absent, 'an absent lsof must not resolve');
      assert.strictEqual(absent.code, 'RECOVERY_EVIDENCE_UNKNOWN');
      assert.deepStrictEqual(missing.files(), ['/usr/sbin/lsof', '/usr/bin/lsof']);
    } finally { await fs.promises.rm(codexHome, { recursive: true, force: true }); }
  });
});

it('resamples a temporarily unknown current controller before granting a preservation challenge', async () => {
  const { createSurvivingOwnerRecovery } = require('../lib/surviving-owner-recovery');
  const dataDir = tmpDataDir();
  let currentSamples = 0;
  const identity = (pid) => ({ pid, birth: `fixture-birth-${pid}`, uid: process.getuid(), executable: process.execPath });
  const target = (pid, hostPid) => ({ ...identity(pid), hostId: `pool-${hostPid}`, host: identity(hostPid), socketPath: `/tmp/fixture-${hostPid}.sock`, recipeDigest: 'a'.repeat(64) });
  try {
    const recovery = createSurvivingOwnerRecovery({ dataDir,
      sampleProcess: async (pid) => {
        if (pid === 9) return { state: 'dead', pid };
        assert.strictEqual(pid, process.pid);
        currentSamples++;
        return currentSamples === 1 ? { state: 'unknown', pid } : { state: 'alive', ...identity(pid) };
      },
      probeHost: async () => assert.fail('no host probing before preservation'),
      shutdownDuplicate: async () => assert.fail('no retirement before preservation'),
      refreshHost: async () => assert.fail('no registry publication before preservation'),
      verifyAdoption: async () => assert.fail('no adoption before preservation'),
      verifyEvidence: async () => assert.fail('no evidence consumption before preservation'),
    });
    const original = target(101, 301);
    await recovery.stage({ logicalSessionId: 'sampler-retry', nativeThreadId: 'thread-retry',
      original, duplicate: target(202, 302), expectedOldController: identity(9),
      draft: { revision: 'draft', digest: 'd'.repeat(64), backupPath: '/tmp/private-fixture-draft' },
      writerWitness: { kind: 'operator-selected-original', provider: 'codex', nativeThreadId: 'thread-retry', codexHome: '/tmp/fixture-home', lockFile: { dev: '1', inode: '2' }, holder: identity(101) },
    });
    assert.strictEqual((await recovery.bootstrap()).reason, 'current-controller-unverified');
    assert.strictEqual((await recovery.bootstrap()).reason, 'awaiting-preservation');
    assert.strictEqual(currentSamples, 2);
  } finally { await fs.promises.rm(dataDir, { recursive: true, force: true }); }
});

it('keeps after-adopt admission held across transient and ready-to-adopt replies until completion', async (t) => {
  const core = require('../lib/surviving-owner-recovery');
  const { waitFor } = require('../../../tools/wait-for');
  const dataDir = tmpDataDir();
  const identity = (pid) => ({ pid, birth: `fixture-birth-${pid}`, uid: process.getuid(), executable: process.execPath });
  const target = (pid, hostPid) => ({ ...identity(pid), hostId: `pool-${hostPid}`, host: identity(hostPid), socketPath: `/tmp/fixture-${hostPid}.sock`, recipeDigest: 'a'.repeat(64) });
  const unused = async () => assert.fail('no production evidence adapter is used in this scheduler test');
  const bootstrapPath = require.resolve('../lib/surviving-owner-bootstrap');
  const previousModule = require.cache[bootstrapPath];
  const realSetTimeout = setTimeout;
  try {
    const staging = core.createSurvivingOwnerRecovery({ dataDir, sampleProcess: unused, probeHost: unused, shutdownDuplicate: unused, refreshHost: unused, verifyAdoption: unused, verifyEvidence: unused });
    await staging.stage({ logicalSessionId: 'after-adopt-retry', nativeThreadId: 'thread-retry',
      original: target(101, 301), duplicate: target(202, 302), expectedOldController: identity(9),
      draft: { revision: 'draft', digest: 'd'.repeat(64), backupPath: '/tmp/private-fixture-draft' },
      writerWitness: { kind: 'operator-selected-original', provider: 'codex', nativeThreadId: 'thread-retry', codexHome: '/tmp/fixture-home', lockFile: { dev: '1', inode: '2' }, holder: identity(101) },
    });
    const results = [{ status: 'pending', reason: 'temporary-sample-unknown' }, { status: 'ready-to-adopt' }, { status: 'completed' }];
    let calls = 0, finished = false;
    t.mock.method(core, 'createSurvivingOwnerRecovery', () => ({ bootstrap: async () => results[calls++] }));
    delete require.cache[bootstrapPath];
    const { createSurvivingOwnerBootstrap } = require('../lib/surviving-owner-bootstrap');
    const bootstrap = createSurvivingOwnerBootstrap({ dataDir, bootId: 'after-adopt-fixture', manager: { hosts: new Map() }, getTasks: unused, getSession: unused, log() {} });
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const pending = bootstrap.afterAdopt().then((result) => { finished = true; return result; });
    await waitFor(() => calls >= 1, { setTimeoutFn: realSetTimeout, label: 'first adoption proof' });
    assert.strictEqual(finished, false, 'one transient reply must not finish the restore barrier');
    assert.throws(() => bootstrap.assertAdmission('after-adopt-retry'), /pending owner recovery/);
    for (const id of ['omitted-live-sibling', 'new-logical-id']) {
      assert.throws(() => bootstrap.assertAdmission(id), /pending owner recovery/, 'manifest omissions cannot permit writes');
      assert.strictEqual(bootstrap.protectsSession(id), true);
    }
    t.mock.timers.tick(500);
    await waitFor(() => calls >= 2, { setTimeoutFn: realSetTimeout, label: 'second adoption proof' });
    assert.strictEqual(finished, false, 'ready-to-adopt is not completed adoption');
    assert.throws(() => bootstrap.assertAdmission('omitted-live-sibling'), /pending owner recovery/);
    assert.strictEqual(bootstrap.protectsSession('new-logical-id'), true);
    t.mock.timers.tick(500);
    assert.strictEqual((await pending).status, 'completed');
    assert.strictEqual(calls, 3);
    assert.doesNotThrow(() => bootstrap.assertAdmission('after-adopt-retry'));
    for (const id of ['omitted-live-sibling', 'new-logical-id']) {
      assert.doesNotThrow(() => bootstrap.assertAdmission(id));
      assert.strictEqual(bootstrap.protectsSession(id), false);
    }
  } finally {
    t.mock.restoreAll(); t.mock.timers.reset();
    if (previousModule) require.cache[bootstrapPath] = previousModule; else delete require.cache[bootstrapPath];
    await fs.promises.rm(dataDir, { recursive: true, force: true });
  }
});

it('logical host closure counting folds only complete current uniquely owned CJS families', (t) => {
  const { countLogicalModules } = require('../tests/helpers/logical-module-count');
  const { analyze } = require('../../../tools/split-file/analyze');
  const { plan: makePlan } = require('../../../tools/split-file/plan');
  const { emitCjs, sha256 } = require('../../../tools/split-file/emit-cjs');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'host-logical-closure-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const entry = 'lib/fixture.js';
  const source = "'use strict';\nconst VALUE = 7;\nfunction value() { return VALUE; }\nmodule.exports = { value };\n";
  const model = analyze(source, { entry, kind: 'cjs' });
  const plan = makePlan(model, { entry, layoutDir: 'lib/fixture', target: 1000, cap: 1500, sourceSha256: sha256(source) });
  assert.deepEqual(plan.refusals, []);
  const rawPlan = JSON.stringify(plan, null, 2) + '\n';
  const planPath = 'lint/split-plans/lib-fixture.json';
  const manifestPath = 'lint/split-manifests/lib-fixture.js.json';
  const emitted = emitCjs({ source, model, plan, planPath, planSha256: sha256(rawPlan) });
  const write = (rel, text) => {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), text);
  };
  for (const [rel, text] of emitted.files) write(rel, text);
  write(planPath, rawPlan);
  const rawManifest = JSON.stringify(emitted.manifest, null, 2) + '\n';
  write(manifestPath, rawManifest);
  const files = [...emitted.files.keys()];
  assert.ok(files.length > 1);
  assert.equal(countLogicalModules(files, { root }), 1);
  assert.equal(countLogicalModules(files.slice(1), { root }), files.length - 1, 'a fragment-only closure is never collapsed');
  const loader = emitted.files.get(entry);
  const lastImport = loader.split('\n').findLast(line => /^require\(/.test(line));
  write(entry, loader.replace(lastImport, '// omitted owned member'));
  assert.throws(() => countLogicalModules(files, { root }), /import every planned member/);
  write(entry, loader);
  const stateSource = emitted.files.get(files[1]);
  write(files[1], 'module.exports = {};\n');
  assert.throws(() => countLogicalModules(files, { root }), /canonical object|Object.create/);
  write(files[1], stateSource);
  write('lib/unrelated.js', 'module.exports = {};\n');
  assert.equal(countLogicalModules([...files, 'lib/unrelated.js'], { root }), 2, 'every unowned module still counts');
  assert.throws(() => countLogicalModules([...files, files[0]], { root }), /unique/);
  assert.throws(() => countLogicalModules(['../escape.js'], { root }), /safe repository-relative/);
  write(planPath, rawPlan + '\n');
  assert.throws(() => countLogicalModules(files, { root }), /bind the current plan/);
  write(planPath, rawPlan);
  write(manifestPath, JSON.stringify({ ...emitted.manifest, files: files.slice(1) }));
  assert.throws(() => countLogicalModules(files, { root }), /exactly the ordered planned members/);
  write(manifestPath, rawManifest);
  write('lint/split-manifests/other.js.json', JSON.stringify({ entry: 'lib/other.js', kind: 'cjs', files: [files[1]] }));
  assert.throws(() => countLogicalModules(files, { root }), /ambiguous closure owner/);
  fs.unlinkSync(path.join(root, 'lint/split-manifests/other.js.json'));
  fs.unlinkSync(path.join(root, files[1]));
  assert.throws(() => countLogicalModules(files, { root }), /ENOENT/);
});

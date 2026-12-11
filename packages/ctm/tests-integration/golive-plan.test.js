'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const Database = require('better-sqlite3');

const {
  STEP_IDS,
  createGolivePlan,
  redactGolivePlanSteps,
  golivenBackupsDir,
  listGoliveSnapshots,
  isoToSnapshotName,
} = require('../lib/golive-plan');

// ---------------------------------------------------------------------------
// Test harness: a fully-faked, mutable collaborator set so each test can drive
// individual steps through pending -> user_action -> verified without any
// real network/CLI/DB access. `state` below is the fixture's own mutable
// "world" (not golive-plan's persisted state file) that the fakes read/write.
// ---------------------------------------------------------------------------

function makeWorld(overrides = {}) {
  return {
    healthOk: true,
    listenersOk: true,
    identity: { instanceId: 'ctm-test-host-3456', hostFingerprint: 'fp-1' },
    serveConfigured: false,
    serveEnableUrl: 'https://login.tailscale.com/admin/serve',
    serveUrl: 'https://ctm-test.tail0000.ts.net',
    servePrivateProbeOk: true,
    tunnelSignedIn: false,
    tunnelDeviceCode: 'ABCD-1234',
    tunnelLoginUrl: 'https://microsoft.com/devicelogin',
    tunnelRunning: false,
    tunnelOrigin: 'https://ctm-test.devtunnels.ms',
    tunnelProbeOk: true,
    originWarnings: [],
    originValue: 'https://ctm-test.devtunnels.ms',
    pairedDevices: 0,
    pairedCredentials: 0,
    nowMs: Date.parse('2026-07-10T12:00:00.000Z'),
    ...overrides,
  };
}

function makeDeps(dataDir, world) {
  return {
    dataDir,
    now: () => world.nowMs,
    preflight: {
      checkHealth: async () => ({ ok: world.healthOk, detail: world.healthOk ? '' : 'health probe failing' }),
      auditListeners: async () => ({ ok: world.listenersOk, detail: world.listenersOk ? '' : 'wildcard bind detected' }),
      dbPath: () => world.dbPath || '',
      configSnapshot: () => ({ CTM_HOST: '127.0.0.1' }),
      // The snapshot's live-db copy is now a dependency
      // (production: db.js's copyLiveDatabaseTo). This test double keeps the fixture's
      // observable shape -- one file under the snapshot dir, no -wal/-shm -- for the
      // non-SQLite placeholder files this suite writes; exercises the real
      // SQLite-mediated copy against a live WAL db.
      copyLiveDb: async (dest) => {
        if (!world.dbPath) return;
        fs.copyFileSync(world.dbPath, dest);
      },
    },
    identity: {
      readIdentityFile: () => (world.identity ? { ...world.identity } : null),
    },
    tailscale: {
      detectPrivatePath: async () => {
        if (world.serveConfigured) {
          return {
            backend_state: 'Running',
            magicdns_name: 'ctm-test.tail0000.ts.net',
            serve: { configured: true, serve_url: world.serveUrl, proxies: [] },
            cert_fallback_available: true,
          };
        }
        return {
          backend_state: 'Running',
          magicdns_name: 'ctm-test.tail0000.ts.net',
          serve: { configured: false, not_enabled: true, enable_url: world.serveEnableUrl },
          cert_fallback_available: true,
        };
      },
      applyServe: async () => {
        world.serveConfigured = true;
        return { ok: true, serve_url: world.serveUrl };
      },
      probe: async () => ({ ok: world.servePrivateProbeOk, status: world.servePrivateProbeOk ? 200 : 500 }),
      port: 3456,
    },
    tunnel: {
      checkLoginStatus: async () => (world.tunnelSignedIn
        ? { signed_in: true, account: { display: 'user@example.com' } }
        : {
          signed_in: false,
          error: 'Sign in to Microsoft Dev Tunnels.',
          login: { device_code: world.tunnelDeviceCode, login_url: world.tunnelLoginUrl },
        }),
      startLogin: async () => {
        world.tunnelSignedIn = true;
        return { ok: true };
      },
      detectSetup: async () => ({
        signed_in: world.tunnelSignedIn,
        managed_tunnel: { running: world.tunnelRunning, origin: world.tunnelRunning ? world.tunnelOrigin : '' },
      }),
      applySetup: async () => {
        world.tunnelRunning = true;
        return { ok: true, origin: world.tunnelOrigin };
      },
      probePublicAccess: async () => ({ ok: world.tunnelProbeOk }),
      port: 3456,
    },
    origin: {
      getStatus: async () => ({ ok: true, origin: world.originValue, warnings: world.originWarnings }),
      writeLock: async () => ({ ok: true, restart_scheduled: true }),
    },
    pairing: {
      countAuthorizedDevices: async () => world.pairedDevices,
      countCredentials: async () => world.pairedCredentials,
    },
    acceptance: {
      fetchImpl: async (url) => {
        const u = new URL(String(url));
        if (u.pathname === '/api/sessions' || u.pathname === '/api/setup/network') {
          return { ok: false, status: 403 };
        }
        return { ok: true, status: 200 };
      },
      httpRequestImpl: async () => ({ upgraded: false, statusCode: 401 }),
      getManifest: async () => ({ instanceId: world.identity ? world.identity.instanceId : '' }),
    },
  };
}

function mkTmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function findStep(plan, id) {
  return plan.steps.find((s) => s.id === id);
}

async function makeSettledPlan(deps) {
  const plan = createGolivePlan(deps);
  await plan.runStep('preflight');
  await plan.runStep('router_check');
  await plan.runStep('identity_lock');
  await plan.runStep('private_path');
  await plan.runStep('tunnel_signin');
  await plan.runStep('tunnel_create');
  await plan.runStep('origin_lock');
  return plan;
}

// ---------------------------------------------------------------------------
// Full 1 -> 9 walk
// ---------------------------------------------------------------------------

test('full go-live walk: every step transitions pending/user_action -> verified in order', async () => {
  const dataDir = mkTmpDir('ctm-golive-walk-');
  const world = makeWorld({ dbPath: path.join(dataDir, 'fake.sqlite') });
  fs.writeFileSync(world.dbPath, 'fake-db-contents');
  const plan = createGolivePlan(makeDeps(dataDir, world));

  // 1. preflight: no snapshot yet -> pending, then run() creates one -> verified.
  let got = await plan.getPlan();
  assert.equal(findStep(got, 'preflight').status, 'pending');
  let step = await plan.runStep('preflight');
  assert.equal(step.status, 'verified');
  assert.equal(step.evidence.reused_existing_snapshot, false);
  assert.ok(fs.existsSync(step.evidence.backup_dir));
  assert.ok(fs.existsSync(path.join(step.evidence.backup_dir, 'fake.sqlite')));

  // 2. router_check: honor-system confirmation.
  got = await plan.getPlan();
  assert.equal(findStep(got, 'router_check').status, 'user_action');
  assert.deepEqual(findStep(got, 'router_check').user_action, {
    kind: 'confirm',
    label: 'I confirmed there are no port forwards for this host.',
  });
  step = await plan.runStep('router_check');
  assert.equal(step.status, 'verified');

  // 3. identity_lock: found but unpinned -> user_action; run() pins it.
  got = await plan.getPlan();
  assert.equal(findStep(got, 'identity_lock').status, 'user_action');
  step = await plan.runStep('identity_lock');
  assert.equal(step.status, 'verified');
  assert.equal(step.evidence.instance_id, world.identity.instanceId);

  // 4. private_path: Serve not enabled -> user_action with enable_url; run() applies Serve.
  got = await plan.getPlan();
  const privateStep = findStep(got, 'private_path');
  assert.equal(privateStep.status, 'user_action');
  assert.equal(privateStep.user_action.kind, 'visit_url');
  assert.equal(privateStep.user_action.url, world.serveEnableUrl);
  step = await plan.runStep('private_path');
  assert.equal(step.status, 'verified');

  // 5. tunnel_signin: not signed in -> user_action with device code; run() signs in.
  got = await plan.getPlan();
  const signinStep = findStep(got, 'tunnel_signin');
  assert.equal(signinStep.status, 'user_action');
  assert.equal(signinStep.user_action.kind, 'device_code');
  assert.equal(signinStep.user_action.code, world.tunnelDeviceCode);
  step = await plan.runStep('tunnel_signin');
  assert.equal(step.status, 'verified');

  // 6. tunnel_create: not created yet -> pending; run() creates + self-probes.
  got = await plan.getPlan();
  assert.equal(findStep(got, 'tunnel_create').status, 'pending');
  step = await plan.runStep('tunnel_create');
  assert.equal(step.status, 'verified');

  // 7. origin_lock: run() applies + schedules restart (reports running), then verifies.
  got = await plan.getPlan();
  assert.equal(findStep(got, 'origin_lock').status, 'verified');
  step = await plan.runStep('origin_lock');
  assert.ok(step.status === 'verified' || step.status === 'running');

  // 8. pair_passkey: no devices/credentials yet -> user_action; simulate pairing out-of-band.
  got = await plan.getPlan();
  assert.equal(findStep(got, 'pair_passkey').status, 'user_action');
  world.pairedDevices = 1;
  world.pairedCredentials = 1;
  step = await plan.runStep('pair_passkey');
  assert.equal(step.status, 'verified');

  // 9. acceptance: all prior steps settled -> runs the real acceptance checks.
  got = await plan.getPlan();
  assert.equal(findStep(got, 'acceptance').status, 'verified');

  const finalPlan = await plan.getPlan();
  assert.equal(finalPlan.active_step, null);
  assert.ok(finalPlan.steps.every((s) => s.status === 'verified'));
  assert.deepEqual(finalPlan.steps.map((s) => s.id), STEP_IDS);
});

test('private_path: configured Serve without a probe is pending and preserves original evidence', async () => {
  const dataDir = mkTmpDir('ctm-golive-no-probe-');
  const world = makeWorld({ dbPath: path.join(dataDir, 'fake.sqlite'), serveConfigured: true });
  fs.writeFileSync(world.dbPath, 'fake-db-contents');
  const deps = makeDeps(dataDir, world);
  delete deps.tailscale.probe;
  const plan = createGolivePlan(deps);

  const step = findStep(await plan.getPlan(), 'private_path');
  assert.equal(step.status, 'pending');
  assert.match(step.detail, /no \/livez probe is configured/);
  assert.equal(step.evidence.serve.serve_url, world.serveUrl);
  assert.equal(step.evidence.cert_fallback_available, true);
});

test('private_path: a null probe result cannot verify a configured Serve path', async () => {
  const dataDir = mkTmpDir('ctm-golive-null-probe-');
  const world = makeWorld({ dbPath: path.join(dataDir, 'fake.sqlite'), serveConfigured: true });
  fs.writeFileSync(world.dbPath, 'fake-db-contents');
  const deps = makeDeps(dataDir, world);
  deps.tailscale.probe = async () => null;
  const plan = createGolivePlan(deps);

  const step = findStep(await plan.getPlan(), 'private_path');
  assert.equal(step.status, 'failed');
  assert.match(step.detail, /\/livez did not answer/);
  assert.equal(step.evidence.serve.serve_url, world.serveUrl);
});

test('private_path: cert fallback availability alone is pending, not verified', async () => {
  const dataDir = mkTmpDir('ctm-golive-cert-pending-');
  const world = makeWorld({
    dbPath: path.join(dataDir, 'fake.sqlite'),
    serveConfigured: false,
    serveEnableUrl: '',
  });
  fs.writeFileSync(world.dbPath, 'fake-db-contents');
  const deps = makeDeps(dataDir, world);
  deps.tailscale.detectPrivatePath = async () => ({
    backend_state: 'Running',
    serve: { configured: false },
    cert_fallback_available: true,
  });
  const plan = createGolivePlan(deps);

  const step = findStep(await plan.getPlan(), 'private_path');
  assert.equal(step.status, 'pending');
  assert.match(step.detail, /direct-bind cert path has not been verified/);
  assert.equal(step.evidence.cert_fallback_available, true);
});

test('acceptance: incomplete required evidence is pending while real check failures stay failed', async () => {
  const dataDir = mkTmpDir('ctm-golive-acceptance-pending-');
  const world = makeWorld({ dbPath: path.join(dataDir, 'fake.sqlite') });
  fs.writeFileSync(world.dbPath, 'fake-db-contents');
  const deps = makeDeps(dataDir, world);
  world.pairedDevices = 1;
  world.pairedCredentials = 1;
  world.serveConfigured = true;
  world.tunnelSignedIn = true;
  world.tunnelRunning = true;
  world.originValue = 'https://ctm-test.devtunnels.ms';
  world.originWarnings = [];
  const plan = await makeSettledPlan(deps);

  const settled = await plan.getPlan();
  assert.ok(settled.steps.every((step) => step.status === 'verified'), 'prerequisites must be verified');

  await plan.skipStep('private_path', 'test: no private path evidence');
  world.serveUrl = '';
  const incomplete = findStep(await plan.getPlan(), 'acceptance');
  assert.equal(incomplete.status, 'pending');
  assert.equal(incomplete.detail, 'Required acceptance evidence is incomplete.');
  assert.ok(Array.isArray(incomplete.evidence));

  deps.acceptance.getManifest = async () => ({ instanceId: 'ctm-drifted-9999' });
  const failed = findStep(await plan.getPlan(), 'acceptance');
  assert.equal(failed.status, 'failed');
  assert.match(failed.detail, /acceptance checks failed/);
  assert.ok(failed.evidence.some((check) => check.id === 'instance_identity_match' && check.status === 'fail'));
});

// ---------------------------------------------------------------------------
// Resume after restart
// ---------------------------------------------------------------------------

test('resume after restart: a new createGolivePlan over the same state file re-derives progress', async () => {
  const dataDir = mkTmpDir('ctm-golive-resume-');
  const world = makeWorld({ dbPath: path.join(dataDir, 'fake.sqlite') });
  fs.writeFileSync(world.dbPath, 'fake-db-contents');
  const planA = createGolivePlan(makeDeps(dataDir, world));

  await planA.runStep('preflight');
  await planA.runStep('router_check');
  await planA.runStep('identity_lock');

  // Simulate a process restart: brand-new plan instance, same dataDir + world.
  const planB = createGolivePlan(makeDeps(dataDir, world));
  const resumed = await planB.getPlan();
  assert.equal(findStep(resumed, 'preflight').status, 'verified');
  assert.equal(findStep(resumed, 'router_check').status, 'verified');
  assert.equal(findStep(resumed, 'identity_lock').status, 'verified');
  assert.equal(findStep(resumed, 'private_path').status, 'user_action');
  assert.equal(resumed.active_step, 'private_path');
});

// ---------------------------------------------------------------------------
// Verify-on-read recompute (regression detection)
// ---------------------------------------------------------------------------

test('verify-on-read: a previously verified step goes failed when its probe regresses', async () => {
  const dataDir = mkTmpDir('ctm-golive-regress-');
  const world = makeWorld({ dbPath: path.join(dataDir, 'fake.sqlite') });
  fs.writeFileSync(world.dbPath, 'fake-db-contents');
  const plan = createGolivePlan(makeDeps(dataDir, world));

  await plan.runStep('identity_lock');
  let got = await plan.getPlan();
  assert.equal(findStep(got, 'identity_lock').status, 'verified');

  // The instance id changes out from under the pinned value (e.g. a clone /
  // re-image) — no runStep() call, just a fresh read.
  world.identity = { instanceId: 'ctm-different-host-3456', hostFingerprint: 'fp-2' };
  got = await plan.getPlan();
  assert.equal(findStep(got, 'identity_lock').status, 'failed');
  assert.match(findStep(got, 'identity_lock').detail, /Instance id changed/);
});

test('verify-on-read: preflight fails immediately when the health probe regresses', async () => {
  const dataDir = mkTmpDir('ctm-golive-health-');
  const world = makeWorld({ dbPath: path.join(dataDir, 'fake.sqlite') });
  fs.writeFileSync(world.dbPath, 'fake-db-contents');
  const plan = createGolivePlan(makeDeps(dataDir, world));

  await plan.runStep('preflight');
  assert.equal(findStep(await plan.getPlan(), 'preflight').status, 'verified');

  world.healthOk = false;
  const got = await plan.getPlan();
  assert.equal(findStep(got, 'preflight').status, 'failed');
});

// ---------------------------------------------------------------------------
// Redaction contract
// ---------------------------------------------------------------------------

test('redactGolivePlanSteps strips the device_code secret unless secrets are revealed', () => {
  const steps = [
    {
      id: 'tunnel_signin',
      title: 'Tunnel sign-in',
      status: 'user_action',
      detail: '',
      user_action: { kind: 'device_code', code: 'SECRET-CODE', login_url: 'https://microsoft.com/devicelogin', expires_hint: '~15 minutes' },
    },
    {
      id: 'private_path',
      title: 'Private admin path (Tailscale)',
      status: 'user_action',
      detail: '',
      user_action: { kind: 'visit_url', url: 'https://login.tailscale.com/admin/serve' },
    },
    {
      id: 'router_check',
      title: 'Router check',
      status: 'verified',
      detail: 'confirmed',
    },
  ];

  const redacted = redactGolivePlanSteps(steps, { revealSecrets: false });
  assert.equal(redacted[0].user_action.code, '');
  assert.equal(redacted[0].user_action.redacted, true);
  assert.equal(redacted[0].user_action.login_url, 'https://microsoft.com/devicelogin');
  // Non-secret user_action kinds pass through untouched.
  assert.deepEqual(redacted[1].user_action, steps[1].user_action);
  assert.equal(redacted[2].user_action, undefined);

  const revealed = redactGolivePlanSteps(steps, { revealSecrets: true });
  assert.equal(revealed[0].user_action.code, 'SECRET-CODE');
  assert.equal(revealed[0].user_action.redacted, undefined);
});

// ---------------------------------------------------------------------------
// Backup retention
// ---------------------------------------------------------------------------

test('preflight backup retention: keeps the 3 newest golive-* snapshots and never touches other backups', async () => {
  const dataDir = mkTmpDir('ctm-golive-retention-');
  const world = makeWorld({ dbPath: path.join(dataDir, 'fake.sqlite'), nowMs: Date.parse('2026-07-10T12:00:00.000Z') });
  fs.writeFileSync(world.dbPath, 'fake-db-contents');
  const backupsDir = golivenBackupsDir(dataDir);
  fs.mkdirSync(backupsDir, { recursive: true });

  // Pre-seed 3 stale (>24h old) golive-* snapshots plus one unrelated backup
  // directory that retention must never delete.
  const staleTimestamps = [
    '2026-07-05T00-00-00-000Z',
    '2026-07-06T00-00-00-000Z',
    '2026-07-07T00-00-00-000Z',
  ];
  for (const ts of staleTimestamps) {
    fs.mkdirSync(path.join(backupsDir, `golive-${ts}`), { recursive: true });
  }
  fs.mkdirSync(path.join(backupsDir, 'nightly-2026-07-01'), { recursive: true });
  fs.writeFileSync(path.join(backupsDir, 'nightly-2026-07-01', 'marker.txt'), 'do-not-touch');

  const plan = createGolivePlan(makeDeps(dataDir, world));
  const step = await plan.runStep('preflight');
  assert.equal(step.evidence.reused_existing_snapshot, false);

  const snapshotsAfter = listGoliveSnapshots(fs, backupsDir);
  // The new snapshot + the 2 newest of the 3 pre-seeded ones are retained (3 total).
  assert.equal(snapshotsAfter.length, 3);
  assert.ok(snapshotsAfter.includes(isoToSnapshotName(new Date(world.nowMs).toISOString())));
  assert.ok(!snapshotsAfter.includes('golive-2026-07-05T00-00-00-000Z'), 'oldest snapshot should have been pruned');
  assert.ok(fs.existsSync(path.join(backupsDir, 'nightly-2026-07-01', 'marker.txt')), 'non-golive backup must be untouched');

  // A second preflight run within 24h reuses the existing (now-newest) snapshot
  // instead of copying the DB again.
  world.nowMs += 60 * 60 * 1000; // +1h
  const step2 = await plan.runStep('preflight');
  assert.equal(step2.evidence.reused_existing_snapshot, true);
  assert.equal(listGoliveSnapshots(fs, backupsDir).length, 3, 'reuse must not create a new snapshot');
});

// ---------------------------------------------------------------------------
// The snapshot
// copies the LIVE database through SQLite (db.js's copyLiveDatabaseTo dependency), writes no
// -wal/-shm sidecars, and the live writer keeps every lock it held across the snapshot.
// ---------------------------------------------------------------------------

// The lock oracle: a CHILD process opens the file with
// locking_mode=EXCLUSIVE and busy timeout 0 and reads once. If this process still holds any
// lock on the file, the child fails SQLITE_BUSY ("database is locked"); once this process has
// dropped its locks (a plain fs open()+close() of the db does that), the child takes EXCLUSIVE
// and succeeds.
function runLockOracle(dbPath, query = 'select count(*) as n from t') {
  const script = [
    'const D = require(process.argv[1]);',
    'const b = new D(process.argv[2], { timeout: 0 });',
    "b.pragma('locking_mode=EXCLUSIVE');",
    `b.prepare(${JSON.stringify(query)}).get();`,
    'b.close();',
  ].join('\n');
  return spawnSync(process.execPath, ['-e', script, require.resolve('better-sqlite3'), dbPath], { encoding: 'utf8' });
}

test('the preflight snapshot copies the live db through SQLite (no -wal/-shm) and the live writer keeps its locks', async () => {
  const dataDir = mkTmpDir('ctm-golive-live-db-copy-');
  const dbPath = path.join(dataDir, 'task-manager.db');
  const writer = new Database(dbPath);
  writer.pragma('journal_mode = WAL');
  writer.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)');
  writer.prepare('INSERT INTO t (v) VALUES (?)').run('live');
  // The live writer's own WAL pair must exist, so "no -wal/-shm copy" is a real absence.
  assert.ok(fs.existsSync(`${dbPath}-wal`), 'a live WAL writer must have a -wal sidecar');

  const world = makeWorld({ dbPath });
  const deps = makeDeps(dataDir, world);
  // The production copier (db.js copyLiveDatabaseTo) is `await db.backup(dest)` behind the
  // same dependency; this standalone writer is the same SQLite-mediated copy without booting
  // the whole db module.
  deps.preflight.copyLiveDb = async (dest) => {
    const src = new Database(dbPath, { readonly: true, fileMustExist: true });
    try { await src.backup(dest); } finally { src.close(); }
  };

  try {
    const plan = createGolivePlan(deps);
    const step = await plan.runStep('preflight');
    assert.equal(step.evidence.db_copied, true);
    assert.equal(step.evidence.db_copy_error, null);

    const snapshotFiles = fs.readdirSync(step.evidence.backup_dir).sort();
    assert.deepEqual(snapshotFiles, ['config.json', 'task-manager.db'],
      'the snapshot holds one db copy through SQLite and no -wal/-shm sidecars');

    // The copy is a real, readable SQLite database (an SQLite copy, not raw bytes).
    const copy = new Database(path.join(step.evidence.backup_dir, 'task-manager.db'), { readonly: true, fileMustExist: true });
    try { assert.equal(copy.prepare('SELECT count(*) AS n FROM t').get().n, 1); } finally { copy.close(); }

    // The live writer still holds its locks after the snapshot ran.
    const refused = runLockOracle(dbPath);
    assert.notEqual(refused.status, 0, `oracle child must be refused while the live writer holds the db: ${refused.stdout}`);
    assert.match(String(refused.stderr), /database is locked|SQLITE_BUSY/i);

    // Positive control: the oracle is not simply broken -- a plain fs open()+close() of the
    // live db drops this process's locks, and then the child wins.
    fs.closeSync(fs.openSync(dbPath, 'r'));
    const allowed = runLockOracle(dbPath);
    assert.equal(allowed.status, 0, `oracle child must succeed once the process dropped its locks: ${allowed.stderr}`);
  } finally {
    writer.close();
  }
});

// ---------------------------------------------------------------------------
// Concurrency
// ---------------------------------------------------------------------------

test('runStep rejects a concurrent call for the same step id', async () => {
  const dataDir = mkTmpDir('ctm-golive-concurrency-');
  const world = makeWorld({ dbPath: path.join(dataDir, 'fake.sqlite') });
  fs.writeFileSync(world.dbPath, 'fake-db-contents');
  const deps = makeDeps(dataDir, world);

  let releaseFirstCall;
  const gate = new Promise((resolve) => { releaseFirstCall = resolve; });
  const originalStartLogin = deps.tunnel.startLogin;
  deps.tunnel.startLogin = async (...args) => {
    await gate;
    return originalStartLogin(...args);
  };

  const plan = createGolivePlan(deps);
  const first = plan.runStep('tunnel_signin');
  await assert.rejects(plan.runStep('tunnel_signin'), (err) => err.code === 'step_already_running');
  releaseFirstCall();
  const firstResult = await first;
  assert.equal(firstResult.status, 'verified');
});

test('runStep for two DIFFERENT step ids does not race on the persisted state file', async () => {
  const dataDir = mkTmpDir('ctm-golive-cross-race-');
  const world = makeWorld({ dbPath: path.join(dataDir, 'fake.sqlite') });
  fs.writeFileSync(world.dbPath, 'fake-db-contents');
  const deps = makeDeps(dataDir, world);
  const plan = createGolivePlan(deps);

  await Promise.all([plan.runStep('router_check'), plan.runStep('identity_lock')]);
  const got = await plan.getPlan();
  assert.equal(findStep(got, 'router_check').status, 'verified');
  assert.equal(findStep(got, 'identity_lock').status, 'verified');
});

// ---------------------------------------------------------------------------
// Skip + reset
// ---------------------------------------------------------------------------

test('skipStep records a reason and reset() forgets all state', async () => {
  const dataDir = mkTmpDir('ctm-golive-skip-reset-');
  const world = makeWorld({ dbPath: path.join(dataDir, 'fake.sqlite') });
  fs.writeFileSync(world.dbPath, 'fake-db-contents');
  const plan = createGolivePlan(makeDeps(dataDir, world));

  const skipped = await plan.skipStep('router_check', 'no router access on this network');
  assert.equal(findStep(skipped, 'router_check').status, 'skipped');
  assert.match(findStep(skipped, 'router_check').detail, /no router access/);

  const afterReset = await plan.reset();
  assert.equal(findStep(afterReset, 'router_check').status, 'user_action');
});

test('runStep rejects an unknown step id', async () => {
  const dataDir = mkTmpDir('ctm-golive-unknown-');
  const world = makeWorld({ dbPath: path.join(dataDir, 'fake.sqlite') });
  fs.writeFileSync(world.dbPath, 'fake-db-contents');
  const plan = createGolivePlan(makeDeps(dataDir, world));
  await assert.rejects(plan.runStep('not_a_real_step'), (err) => err.code === 'unknown_step');
});

// ---------------------------------------------------------------------------
// router_check scan assist (deps.wanScan) — assist, not a gate
// ---------------------------------------------------------------------------

test('router_check: run() invokes deps.wanScan and stores/surfaces the result without gating status', async () => {
  const dataDir = mkTmpDir('ctm-golive-scan-');
  const world = makeWorld({ dbPath: path.join(dataDir, 'fake.sqlite') });
  fs.writeFileSync(world.dbPath, 'fake-db-contents');
  const deps = makeDeps(dataDir, world);
  let scanCalls = 0;
  deps.wanScan = {
    scan: async () => {
      scanCalls += 1;
      return {
        ran_at: '2026-07-10T12:00:00.000Z',
        wan_ip: '203.0.113.5',
        method: 'direct_connect',
        findings: [
          { port: 22, state: 'closed', evidence: 'refused' },
          { port: 3456, state: 'open', evidence: 'connected' },
          { port: 3457, state: 'filtered', evidence: 'timeout' },
        ],
        caveats: ['hairpin NAT caveat text'],
      };
    },
  };
  const plan = createGolivePlan(deps);

  const step = await plan.runStep('router_check');
  assert.equal(scanCalls, 1);
  // Assist, not a gate: the confirmation checkbox alone verifies this step,
  // even though the scan found an "open" port.
  assert.equal(step.status, 'verified');
  assert.match(step.detail, /OPEN port/);
  assert.equal(step.evidence.scan.wan_ip, '203.0.113.5');
  assert.deepEqual(step.evidence.scan.findings.map((f) => f.port), [22, 3456, 3457]);

  // Surfaced again on a fresh verify-on-read pass (persisted, not just the
  // run() return value).
  const got = await plan.getPlan();
  const routerStep = findStep(got, 'router_check');
  assert.equal(routerStep.status, 'verified');
  assert.equal(routerStep.evidence.scan.wan_ip, '203.0.113.5');
});

test('router_check: a wanScan failure is recorded as evidence, never throws, never gates', async () => {
  const dataDir = mkTmpDir('ctm-golive-scan-fail-');
  const world = makeWorld({ dbPath: path.join(dataDir, 'fake.sqlite') });
  fs.writeFileSync(world.dbPath, 'fake-db-contents');
  const deps = makeDeps(dataDir, world);
  deps.wanScan = { scan: async () => { throw new Error('scanner unreachable'); } };
  const plan = createGolivePlan(deps);

  const step = await plan.runStep('router_check');
  assert.equal(step.status, 'verified');
  assert.equal(step.evidence.scan.error, 'scanner unreachable');
});

test('router_check: with no deps.wanScan configured, behaves exactly as before (no scan field forced)', async () => {
  const dataDir = mkTmpDir('ctm-golive-scan-none-');
  const world = makeWorld({ dbPath: path.join(dataDir, 'fake.sqlite') });
  fs.writeFileSync(world.dbPath, 'fake-db-contents');
  const plan = createGolivePlan(makeDeps(dataDir, world));

  const step = await plan.runStep('router_check');
  assert.equal(step.status, 'verified');
  assert.equal(step.evidence.scan, null);
});

// ---------------------------------------------------------------------------
// method:'cloudflare' dispatch for steps 5-6 (tunnel_signin/tunnel_create)
// ---------------------------------------------------------------------------

function makeCloudflareWorld(overrides = {}) {
  return {
    signedIn: false,
    tunnelRunning: false,
    tunnelOrigin: 'https://ctm.example.com',
    probeOk: true,
    ...overrides,
  };
}

function attachCloudflareDeps(deps, cfWorld) {
  // deps.tunnel (devtunnel) must never be consulted when method:'cloudflare'
  // is selected — make every function throw so a wrong dispatch fails loudly.
  deps.tunnel = {
    checkLoginStatus: async () => { throw new Error('devtunnel path must not run under method:cloudflare'); },
    detectSetup: async () => { throw new Error('devtunnel path must not run under method:cloudflare'); },
    applySetup: async () => { throw new Error('devtunnel path must not run under method:cloudflare'); },
    probePublicAccess: async () => { throw new Error('devtunnel path must not run under method:cloudflare'); },
  };
  deps.method = 'cloudflare';
  deps.cloudflareTunnel = {
    checkLoginStatus: async () => (cfWorld.signedIn
      ? { signed_in: true, account: { display: 'Cloudflare API token configured' } }
      : { signed_in: false, error: 'No Cloudflare credentials found.', login: { login_command: 'cloudflared tunnel login' } }),
    // Intentionally no startLogin — credential entry has no device-code start step.
    detectSetup: async () => ({
      signed_in: cfWorld.signedIn,
      managed_tunnel: { running: cfWorld.tunnelRunning, origin: cfWorld.tunnelRunning ? cfWorld.tunnelOrigin : '' },
    }),
    applySetup: async () => {
      cfWorld.tunnelRunning = true;
      return { ok: true, origin: cfWorld.tunnelOrigin };
    },
    probePublicAccess: async () => ({ ok: cfWorld.probeOk }),
  };
  return deps;
}

test('deps.method as a FUNCTION is re-evaluated per verify (live method switch survives normalizeDeps spread)', async () => {
  const dataDir = mkTmpDir('ctm-golive-cf-livemethod-');
  const world = makeWorld({ dbPath: path.join(dataDir, 'fake.sqlite') });
  fs.writeFileSync(world.dbPath, 'fake-db-contents');
  const cfWorld = makeCloudflareWorld({ signedIn: true });
  const deps = attachCloudflareDeps(makeDeps(dataDir, world), cfWorld);

  // Start as devtunnel via a live function; the devtunnel deps must be
  // consulted (give them a real answer instead of attachCloudflareDeps'
  // throw-on-touch stubs).
  let selected = 'devtunnel';
  deps.method = () => selected;
  let devtunnelChecks = 0;
  deps.tunnel = {
    checkLoginStatus: async () => { devtunnelChecks += 1; return { signed_in: true }; },
    detectSetup: async () => ({ signed_in: true, managed_tunnel: { running: false } }),
    applySetup: async () => ({ ok: true }),
    probePublicAccess: async () => ({ ok: true }),
  };
  const plan = createGolivePlan(deps);

  await plan.getPlan();
  assert.ok(devtunnelChecks > 0, 'devtunnel path consulted while method() returns devtunnel');

  // Flip the live selection — the SAME plan instance must now dispatch to
  // cloudflare without a recreate (normalizeDeps spread must not have frozen
  // the method value at construction time).
  selected = 'cloudflare';
  const before = devtunnelChecks;
  const got = await plan.getPlan();
  assert.equal(devtunnelChecks, before, 'devtunnel path no longer consulted after live switch');
  assert.equal(findStep(got, 'tunnel_signin').status, 'verified');
});

test('method:cloudflare — tunnel_signin dispatches through deps.cloudflareTunnel, never deps.tunnel', async () => {
  const dataDir = mkTmpDir('ctm-golive-cf-signin-');
  const world = makeWorld({ dbPath: path.join(dataDir, 'fake.sqlite') });
  fs.writeFileSync(world.dbPath, 'fake-db-contents');
  const cfWorld = makeCloudflareWorld();
  const deps = attachCloudflareDeps(makeDeps(dataDir, world), cfWorld);
  const plan = createGolivePlan(deps);

  let got = await plan.getPlan();
  const signinStep = findStep(got, 'tunnel_signin');
  assert.equal(signinStep.status, 'user_action');
  assert.equal(signinStep.user_action.kind, 'cloudflare_credentials');

  // run() with no startLogin configured just re-verifies rather than throwing.
  let step = await plan.runStep('tunnel_signin');
  assert.equal(step.status, 'user_action');

  // Simulate credentials having been supplied out-of-band (e.g. through the
  // existing setup endpoints), then re-verify.
  cfWorld.signedIn = true;
  got = await plan.getPlan();
  assert.equal(findStep(got, 'tunnel_signin').status, 'verified');
});

test('method:cloudflare — tunnel_create dispatches through deps.cloudflareTunnel (supervision status + public probe)', async () => {
  const dataDir = mkTmpDir('ctm-golive-cf-create-');
  const world = makeWorld({ dbPath: path.join(dataDir, 'fake.sqlite') });
  fs.writeFileSync(world.dbPath, 'fake-db-contents');
  const cfWorld = makeCloudflareWorld({ signedIn: true });
  const deps = attachCloudflareDeps(makeDeps(dataDir, world), cfWorld);
  const plan = createGolivePlan(deps);

  let got = await plan.getPlan();
  assert.equal(findStep(got, 'tunnel_create').status, 'pending');

  const step = await plan.runStep('tunnel_create');
  assert.equal(step.status, 'verified');
  assert.match(step.detail, /ctm\.example\.com/);

  // A failing public probe fails the step even though cloudflared reports running.
  cfWorld.probeOk = false;
  got = await plan.getPlan();
  assert.equal(findStep(got, 'tunnel_create').status, 'failed');
});

test('method defaults to devtunnel when unset (backward compatible with existing deps.tunnel wiring)', async () => {
  const dataDir = mkTmpDir('ctm-golive-default-method-');
  const world = makeWorld({ dbPath: path.join(dataDir, 'fake.sqlite') });
  fs.writeFileSync(world.dbPath, 'fake-db-contents');
  const plan = createGolivePlan(makeDeps(dataDir, world));
  const got = await plan.getPlan();
  assert.equal(findStep(got, 'tunnel_signin').user_action.kind, 'device_code');
});

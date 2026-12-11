'use strict';

// The worker used to await `mcpReadinessGate` for up to `spec.mcpGateMaxWaitMs ??
// 15000` ms inside a pool request whose own timeout is 15000ms (lib/launch-plan-pool.js:11) --
// a worker thread can't be cancelled per request, so a gateway down for 15s always produced a
// pool timeout and failed the launch, before the fail-open "mcp degraded at launch"
// intent ever got a chance to run. The worker now does exactly ONE bounded probe round
// (maxWaitMs:0, pollMs:0) and reports it honestly; the bounded 15s wait moves server-side (see
// codexLaunchHealth.awaitCodexMcpReadiness, exercised in tests-integration/codex-launch-mcp-
// gate.test.js).

const test = require('node:test');
const { after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
// node:crypto — the WebCrypto GLOBAL exposes no `createPublicKey` / `X509Certificate`, so the
// key/certificate assertions below must use the same module the production code does.
const nodeCrypto = require('node:crypto');

const codexLaunchHealth = require('../lib/codex-launch-health');
const launchPlanWorker = require('../lib/launch-plan-worker');

const WORKER_PATH = path.join(__dirname, '..', 'lib', 'launch-plan-worker.js');

// ---------------------------------------------------------------------------------------------
// fixture teardown (test-quality repair): every throwaway root THIS file creates under
// os.tmpdir is registered in `fixtureRoots` AT CREATION -- makeTempDir/makeNativeDataDir below
// plus the two direct mkdtemp sites in the case -- so a case that fails before its first
// assertion still leaves nothing behind.
//
// This file-level `after()` hook removes exactly those LOGGED roots, once the whole file's tests are
// done: by then every case's own `finally` has closed and joined its pool (and, with it, the pool's
// worker threads) and its inspector child, so a tree is never removed while an owned writer may
// still be running. Removal is recursive+force on the logged root only -- never a glob, a shared
// os.tmpdir() sweep or a host path -- and one undeletable root never hides the others.
// ---------------------------------------------------------------------------------------------
const fixtureRoots = new Set();

after(() => {
  const failures = [];
  for (const root of fixtureRoots) {
    try {
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
    } catch (error) {
      failures.push(new Error(`fixture root was not removed: ${root}: ${(error && error.message) || error}`));
    }
  }
  fixtureRoots.clear();
  if (failures.length) throw new AggregateError(failures, 'Fixture teardown failed');
});

function makeTempDir() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-launch-plan-worker-no-network-wait-'));
  fixtureRoots.add(root);
  return root;
}

// Mirrors tests-integration/codex-launch-mcp-gate.test.js's makeFakeCodexBinary: an explicit
// executable path (containing '/') takes prepareLaunchPlan's direct fs.accessSync branch, so
// this test never touches the real agent-cli-cache or whatever codex/claude happens to be on
// the host running the suite.
function makeFakeCodexBinary(dir) {
  const binPath = path.join(dir, 'codex');
  fs.writeFileSync(binPath, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  return binPath;
}

function baseSpec(dir, extra = {}) {
  fs.mkdirSync(path.join(dir, '.codex'), { recursive: true });
  return {
    cmd: makeFakeCodexBinary(dir),
    args: ['--dummy'],
    cwd: dir,
    homeDir: dir,
    env: { HOME: dir },
    skipProjectConfig: true,
    skipSkillRepair: true,
    codexTransportGuard: false,
    ...extra,
  };
}

test('lib/launch-plan-worker.js no longer threads spec.mcpGateMaxWaitMs into any probe call', () => {
  const source = fs.readFileSync(WORKER_PATH, 'utf8');
  assert.ok(!/const mcpGateMaxWaitMs/.test(source), 'the old defaulting constant must be deleted');
  assert.ok(!/mcpGateMaxWaitMs\s*\?\?/.test(source), 'no default-coalescing on the removed option');
  assert.ok(!/maxWaitMs:\s*mcpGateMaxWaitMs/.test(source), 'the removed option must never be forwarded as maxWaitMs');
  const occurrences = source.match(/mcpGateMaxWaitMs/g) || [];
  assert.equal(occurrences.length, 2,
    'the token may only appear twice: the top-of-function removal guard (spec.mcpGateMaxWaitMs !== undefined) and the TypeError message text');
});

test('prepareLaunchPlan does exactly one probe round, never waits, even with probes that always fail', async () => {
  const dir = makeTempDir();
  const originalGate = codexLaunchHealth.mcpReadinessGate;
  codexLaunchHealth.mcpReadinessGate = (opts = {}) => {
    if (Number(opts.maxWaitMs) > 0) throw new Error('must never call mcpReadinessGate with maxWaitMs > 0 from the worker');
    if (typeof opts.sleep === 'function') {
      const wrappedSleep = opts.sleep;
      opts = { ...opts, sleep: async (...a) => { throw new Error('must never sleep from the worker'); } };
      void wrappedSleep;
    }
    return originalGate(opts);
  };
  try {
    const plan = await launchPlanWorker.prepareLaunchPlan(baseSpec(dir, {
      probeMcpGateway: async () => false,
      probeMemdaMcp: async () => false,
    }));
    assert.equal(plan.maintenance.codexHealth.mcpReadinessGate.waitedMs, 0);
    assert.deepEqual(plan.mcpDegradedAtLaunch.sort(), ['gateway', 'memda']);
  } finally {
    codexLaunchHealth.mcpReadinessGate = originalGate;
  }
});

test('a spec carrying mcpGateMaxWaitMs rejects with the removal TypeError', async () => {
  const dir = makeTempDir();
  await assert.rejects(
    () => launchPlanWorker.prepareLaunchPlan(baseSpec(dir, { mcpGateMaxWaitMs: 0 })),
    (err) => {
      assert.ok(err instanceof TypeError);
      assert.equal(err.message, 'spec.mcpGateMaxWaitMs was removed: the MCP readiness wait is server-side (awaitCodexMcpReadiness)');
      return true;
    },
  );
});

// ---------------------------------------------------------------------------------------------
// Native auth over mTLS with routed subagents.
//
// Everything below runs the REAL launch-plan worker thread (via the real pool), the REAL crypto and
// the REAL filesystem under a throwaway os.tmpdir() data directory. Nothing here touches the host's
// own data dir, settings, keychain, primary port or a running service.
// ---------------------------------------------------------------------------------------------

const { describe, it } = require('node:test');
const nativeLeadTls = require('../lib/native-lead-tls');
const nativeLeadSettings = require('../lib/native-lead-settings');
const launchPlanPoolMod = require('../lib/launch-plan-pool');

function makeNativeDataDir() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-native-lead-settings-'));
  fixtureRoots.add(root);
  const dataDir = path.join(root, 'data');
  fs.mkdirSync(dataDir, { mode: 0o700 });
  return { root, dataDir };
}

function nativeOwner(overrides = {}) {
  return { ctmSessionId: 'worker-session', processGeneration: 3, providerThreadId: 'worker-thread', ...overrides };
}

const CLEAR_INSPECTION = Object.freeze({ version: 1, conflicts: [], adminPolicyHelper: false });

// The parent-known reservation, reproduced here because these tests drive the WORKER API directly:
// exclusive creation of the attempt container plus the authority candidate, then the captured
// identity the worker must verify before it writes anything.
async function reserveNativeDescriptor({ dataDir, owner, settingsRef }) {
  const attemptDir = nativeLeadTls.nativeLeadAttemptDir({ dataDir, owner, settingsRef });
  const candidateDir = nativeLeadTls.nativeLeadAuthorityCandidateDir({ dataDir, settingsRef });
  await fs.promises.mkdir(path.dirname(attemptDir), { recursive: true, mode: 0o700 });
  // The authority candidate lives under `native-lead-tls/`, whose absence was the measured ENOENT:
  // reserving `<dataDir>/native-lead-tls/<ref>` requires that parent to exist first. The production
  // client creates (and re-validates) both generated parents before it reserves anything, and this
  // fixture reproduces that ordering exactly.
  await fs.promises.mkdir(path.dirname(candidateDir), { recursive: true, mode: 0o700 });
  await fs.promises.mkdir(attemptDir, { mode: 0o700 });
  await fs.promises.mkdir(candidateDir, { mode: 0o700 });
  const attemptStat = await fs.promises.lstat(attemptDir);
  const candidateStat = await fs.promises.lstat(candidateDir);
  return {
    attemptDir,
    candidateDir,
    descriptor: {
      attempt: { path: attemptDir, dev: attemptStat.dev, ino: attemptStat.ino, uid: attemptStat.uid, mode: attemptStat.mode },
      authorityCandidate: { path: candidateDir, dev: candidateStat.dev, ino: candidateStat.ino, uid: candidateStat.uid, mode: candidateStat.mode },
    },
  };
}

async function runNativeOperation(spec, { pool } = {}) {
  const owned = pool || launchPlanPoolMod.createLaunchPlanPool({ poolSize: 1 });
  const ownPool = !pool;
  try {
    return await owned.prepare(spec, { lane: 'interactive' });
  } finally {
    if (ownPool) await owned.close();
  }
}

describe('worker: private authority, attempt files and client issuance', () => {
  it('publishes one authority and one private attempt whose generated env points at real files', async () => {
    const { dataDir } = makeNativeDataDir();
    const owner = nativeOwner();
    const settingsRef = 'a'.repeat(32);
    const endpoint = 'https://127.0.0.1:3461/native-lead/v1';
    const { attemptDir, descriptor } = await reserveNativeDescriptor({ dataDir, owner, settingsRef });

    const result = await runNativeOperation({
      operation: 'native-lead-settings',
      launchArgs: ['--resume', 'abc'],
      endpoint,
      owner,
      dataDir,
      cwd: dataDir,
      env: {},
      descriptor,
      settingsRef,
      inspection: CLEAR_INSPECTION,
    });

    assert.equal(result.settingsRef, settingsRef);
    assert.equal(result.endpoint, endpoint);
    assert.match(result.fingerprint, /^[0-9a-f]{64}$/);
    // The returned argv names the GENERATED settings path, not the raw input (nothing to re-derive).
    assert.deepEqual(result.launchArgs, ['--resume', 'abc', '--settings',
      nativeLeadTls.nativeLeadSettingsPath({ dataDir, owner, settingsRef })]);
    // SERIALIZABLE and secret-free: no PEM, no key contents, no function may cross the wire.
    assert.equal(JSON.stringify(result).includes('PRIVATE KEY'), false);
    assert.equal(JSON.stringify(result).includes('BEGIN CERTIFICATE'), false);
    assert.deepEqual(Object.keys(result).sort(), ['endpoint', 'fingerprint', 'launchArgs', 'receipt', 'settingsRef']);

    // The private tree has the required modes: 0700 directories, 0600 regular files.
    for (const dir of [path.join(dataDir, 'native-lead-tls'), attemptDir]) {
      assert.equal((fs.statSync(dir).mode & 0o777), 0o700, dir);
    }
    for (const name of ['owner.json', 'settings.json', 'ca.pem', 'client-cert.pem', 'client-key.pem']) {
      const stat = fs.lstatSync(path.join(attemptDir, name));
      assert.equal(stat.isFile(), true, name);
      assert.equal(stat.isSymbolicLink(), false, name);
      assert.equal((stat.mode & 0o777), 0o600, name);
    }
    for (const name of ['authority.json']) {
      const stat = fs.lstatSync(path.join(dataDir, 'native-lead-tls', name));
      assert.equal((stat.mode & 0o777), 0o600, name);
    }
    // The candidate directory is removed by its own successful publication: no shared CA-file race.
    assert.equal(fs.existsSync(descriptor.authorityCandidate.path), false);

    // The generated env is EXACTLY the four values, spelled as absolute paths inside the attempt.
    const settings = JSON.parse(fs.readFileSync(path.join(attemptDir, 'settings.json'), 'utf8'));
    assert.deepEqual(Object.keys(settings.env).sort(),
      ['ANTHROPIC_BASE_URL', 'CLAUDE_CODE_CLIENT_CERT', 'CLAUDE_CODE_CLIENT_KEY', 'NODE_EXTRA_CA_CERTS']);
    assert.equal(settings.env.ANTHROPIC_BASE_URL, endpoint);
    for (const key of ['CLAUDE_CODE_CLIENT_CERT', 'CLAUDE_CODE_CLIENT_KEY', 'NODE_EXTRA_CA_CERTS']) {
      assert.equal(path.isAbsolute(settings.env[key]), true, key);
      assert.equal(path.dirname(settings.env[key]), attemptDir, key);
      assert.equal(fs.existsSync(settings.env[key]), true, key);
    }
    // The owner stamp is bounded, carries the public fingerprint and never a PEM or the endpoint's
    // private material.
    const stampText = fs.readFileSync(path.join(attemptDir, 'owner.json'), 'utf8');
    assert.ok(Buffer.byteLength(stampText, 'utf8') <= 4096);
    const stamp = JSON.parse(stampText);
    assert.deepEqual(stamp.owner, owner);
    assert.equal(stamp.settingsRef, settingsRef);
    assert.equal(stamp.fingerprint, result.fingerprint);

    // The receipt names the SAME directory identity the parent captured.
    assert.equal(result.receipt.attemptDir, attemptDir);
    assert.equal(result.receipt.dev, descriptor.attempt.dev);
    assert.equal(result.receipt.ino, descriptor.attempt.ino);
    assert.equal(result.receipt.fingerprint, result.fingerprint);

    // The published authority is one complete, verifiable bundle (matching halves, CA-signed leaf).
    const bundle = JSON.parse(fs.readFileSync(path.join(dataDir, 'native-lead-tls', 'authority.json'), 'utf8'));
    assert.equal(bundle.version, 1);
    const authority = await nativeLeadTls.loadNativeLeadAuthority({ dataDir });
    assert.match(authority.authorityFingerprint, /^[0-9a-f]{64}$/);
    assert.equal(nativeLeadTls.certificateFingerprint(bundle.caPem), authority.authorityFingerprint);
    // The client key really belongs to the client certificate the CLI will present.
    const clientCert = fs.readFileSync(path.join(attemptDir, 'client-cert.pem'), 'utf8');
    const clientKey = fs.readFileSync(path.join(attemptDir, 'client-key.pem'), 'utf8');
    assert.equal(nativeLeadTls.certificateFingerprint(clientCert), result.fingerprint);
    assert.equal(
      nodeCrypto.createPublicKey({ key: clientKey, format: 'pem' }).export({ type: 'spki', format: 'der' })
        .toString('base64'),
      nodeCrypto.createPublicKey({ key: clientCert, format: 'pem' }).export({ type: 'spki', format: 'der' })
        .toString('base64'),
    );
  });

  it('two concurrent preparations publish exactly one authority that both clients verify against', async () => {
    const { dataDir } = makeNativeDataDir();
    const ownerA = nativeOwner({ providerThreadId: 'worker-thread-a' });
    const ownerB = nativeOwner({ providerThreadId: 'worker-thread-b' });
    const pool = launchPlanPoolMod.createLaunchPlanPool({ poolSize: 2 });
    try {
      const reservations = await Promise.all([
        reserveNativeDescriptor({ dataDir, owner: ownerA, settingsRef: 'b'.repeat(32) }),
        reserveNativeDescriptor({ dataDir, owner: ownerB, settingsRef: 'c'.repeat(32) }),
      ]);
      const results = await Promise.all(reservations.map((reservation, index) => runNativeOperation({
        operation: 'native-lead-settings',
        launchArgs: [],
        endpoint: `https://127.0.0.1:${3462 + index}/native-lead/v1`,
        owner: index === 0 ? ownerA : ownerB,
        dataDir,
        cwd: dataDir,
        env: {},
        descriptor: reservation.descriptor,
        settingsRef: index === 0 ? 'b'.repeat(32) : 'c'.repeat(32),
        inspection: CLEAR_INSPECTION,
      }, { pool })));
      assert.equal(results.length, 2);
      const authority = await nativeLeadTls.loadNativeLeadAuthority({ dataDir });
      for (const result of results) {
        // Both client leaves were signed by the ONE published authority, so both verify against it.
        const attempt = result.receipt.attemptDir;
        // The client PEM is read ONCE, as TEXT: `certificateFingerprint` deliberately hashes the DER raw
        // bytes of a Buffer (that is what a TLS peer's `raw` gives it) and only parses a PEM when handed a
        // STRING. Passing the un-decoded PEM bytes made this fixture compare a hash of the PEM encoding
        // against `result.fingerprint`, which is the DER fingerprint — the fixture's representation error,
        // not a production one. The single-preparation case above reads it the same way.
        const clientCertPem = fs.readFileSync(path.join(attempt, 'client-cert.pem'), 'utf8');
        const client = new nodeCrypto.X509Certificate(clientCertPem);
        assert.equal(client.verify(nodeCrypto.createPublicKey(authority.caPem)), true);
        assert.equal(nativeLeadTls.certificateFingerprint(clientCertPem), result.fingerprint);
      }
      // Neither reservation leaves a candidate link behind.
      for (const reservation of reservations) assert.equal(fs.existsSync(reservation.candidateDir), false);
    } finally {
      await pool.close();
    }
  });

  it('an unknown pool operation is refused instead of being planned as a launch', async () => {
    const pool = launchPlanPoolMod.createLaunchPlanPool({ poolSize: 1 });
    try {
      await assert.rejects(
        () => pool.prepare({ operation: 'definitely-not-an-operation' }, { lane: 'interactive' }),
        (error) => error.operationCode === 'launch_plan_operation_unknown'
          && error.code === 'launch_preflight_unavailable',
      );
    } finally {
      await pool.close();
    }
  });
});

describe('worker: strict explicit-settings snapshot', () => {
  let explicitSequence = 0;
  async function prepareWithExplicit({ launchArgs, cwd, dataDir }) {
    // Every call reserves its OWN ref: a second preparation for the same owner+ref is refused by the
    // parent's exclusive reservation, which is a different contract from this one.
    explicitSequence += 1;
    const owner = nativeOwner();
    const settingsRef = String(explicitSequence).padStart(32, '0');
    const { descriptor } = await reserveNativeDescriptor({ dataDir, owner, settingsRef });
    return runNativeOperation({
      operation: 'native-lead-settings',
      launchArgs,
      endpoint: 'https://127.0.0.1:3465/native-lead/v1',
      owner,
      dataDir,
      cwd,
      env: {},
      descriptor,
      settingsRef,
      inspection: CLEAR_INSPECTION,
    });
  }

  it('preserves hooks/model/permissions/unknown fields and edits ONLY the four env values', async () => {
    const { root, dataDir } = makeNativeDataDir();
    const explicitPath = path.join(root, 'explicit.json');
    fs.writeFileSync(explicitPath, JSON.stringify({
      model: 'claude-opus-5',
      hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'true' }] }] },
      permissions: { allow: ['Bash(ls:*)'] },
      customHeaders: { 'x-keep': '1' },
      unknownFuture: { a: [1, 2] },
      env: { KEEP_ME: 'yes', ANTHROPIC_AUTH_TOKEN: 'caller-owned' },
    }), { mode: 0o600 });

    const result = await prepareWithExplicit({
      launchArgs: ['--model', 'opus', '--settings', explicitPath], cwd: root, dataDir,
    });
    const settings = JSON.parse(fs.readFileSync(result.receipt.settingsPath, 'utf8'));
    assert.equal(settings.model, 'claude-opus-5');
    assert.deepEqual(settings.hooks, { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'true' }] }] });
    assert.deepEqual(settings.permissions, { allow: ['Bash(ls:*)'] });
    assert.deepEqual(settings.customHeaders, { 'x-keep': '1' });
    assert.deepEqual(settings.unknownFuture, { a: [1, 2] });
    // The caller's own keys are preserved verbatim; CTM never ADDS a credential.
    assert.equal(settings.env.KEEP_ME, 'yes');
    assert.equal(settings.env.ANTHROPIC_AUTH_TOKEN, 'caller-owned');
  });

  it('accepts one leading BOM and standard duplicate-key last-wins, and an empty file as {}', async () => {
    const { root, dataDir } = makeNativeDataDir();
    const bomPath = path.join(root, 'bom.json');
    fs.writeFileSync(bomPath, `\uFEFF${JSON.stringify({ model: 'from-bom' })}`, { mode: 0o600 });
    const bomResult = await prepareWithExplicit({ launchArgs: ['--settings', bomPath], cwd: root, dataDir });
    assert.equal(JSON.parse(fs.readFileSync(bomResult.receipt.settingsPath, 'utf8')).model, 'from-bom');

    const dupPath = path.join(root, 'dup.json');
    fs.writeFileSync(dupPath, '{"model":"first","env":{"KEEP":"a"},"model":"last"}', { mode: 0o600 });
    const dupResult = await prepareWithExplicit({ launchArgs: ['--settings', dupPath], cwd: root, dataDir });
    const dup = JSON.parse(fs.readFileSync(dupResult.receipt.settingsPath, 'utf8'));
    assert.equal(dup.model, 'last', 'standard JSON duplicate keys are last-wins');
    assert.equal(dup.env.KEEP, 'a');

    const emptyPath = path.join(root, 'empty.json');
    fs.writeFileSync(emptyPath, '   \n', { mode: 0o600 });
    const emptyResult = await prepareWithExplicit({ launchArgs: ['--settings', emptyPath], cwd: root, dataDir });
    const empty = JSON.parse(fs.readFileSync(emptyResult.receipt.settingsPath, 'utf8'));
    assert.deepEqual(Object.keys(empty), ['env'], 'whitespace-only contents mean {}');
  });

  it('refuses comments, trailing commas, a non-object payload, a non-object env and an oversized read', async () => {
    const { root, dataDir } = makeNativeDataDir();
    const cases = [
      ['comment.json', '{"model":"a" /* comment */}'],
      ['trailing.json', '{"model":"a",}'],
      ['array.json', '[1,2,3]'],
      ['scalar.json', '"just-a-string"'],
      ['env-array.json', '{"env":[1,2]}'],
    ];
    for (const [name, body] of cases) {
      const file = path.join(root, name);
      fs.writeFileSync(file, body, { mode: 0o600 });
      await assert.rejects(
        () => prepareWithExplicit({ launchArgs: ['--settings', file], cwd: root, dataDir }),
        (error) => /native_settings_(json_invalid|env_invalid)/.test(error.operationCode || error.code),
        name,
      );
    }
    // 2 MiB + 1: the input bound is enforced before the file is even parsed as settings.
    const bigPath = path.join(root, 'big.json');
    fs.writeFileSync(bigPath, JSON.stringify({ pad: 'x'.repeat(2 * 1024 * 1024) }), { mode: 0o600 });
    await assert.rejects(
      () => prepareWithExplicit({ launchArgs: ['--settings', bigPath], cwd: root, dataDir }),
      (error) => (error.operationCode || error.code) === 'native_settings_too_large',
    );
  });

  it('an explicit different endpoint/TLS value and an inspection conflict both refuse BEFORE writing', async () => {
    const { root, dataDir } = makeNativeDataDir();
    const conflictPath = path.join(root, 'conflict.json');
    fs.writeFileSync(conflictPath, JSON.stringify({ env: { CLAUDE_CODE_CLIENT_CERT: '/enterprise/client.pem' } }), { mode: 0o600 });
    await assert.rejects(
      () => prepareWithExplicit({ launchArgs: ['--settings', conflictPath], cwd: root, dataDir }),
      (error) => (error.operationCode || error.code) === 'native_tls_settings_conflict',
    );
    assert.equal(fs.existsSync(path.join(dataDir, 'native-lead-tls', 'authority.json')), false,
      'a refused launch must not publish private authority material');

    // A lower-tier conflict reported by the inspector refuses too, and so does unresolved admin policy.
    const owner = nativeOwner();
    const settingsRef = 'e'.repeat(32);
    const { descriptor } = await reserveNativeDescriptor({ dataDir, owner, settingsRef });
    await assert.rejects(() => runNativeOperation({
      operation: 'native-lead-settings', launchArgs: [], endpoint: 'https://127.0.0.1:3466/native-lead/v1',
      owner, dataDir, cwd: root, env: {}, descriptor, settingsRef,
      inspection: { version: 1, conflicts: [{ key: 'NODE_EXTRA_CA_CERTS', source: 'user' }], adminPolicyHelper: false },
    }), (error) => (error.operationCode || error.code) === 'native_tls_settings_conflict');
    await assert.rejects(() => runNativeOperation({
      operation: 'native-lead-settings', launchArgs: [], endpoint: 'https://127.0.0.1:3466/native-lead/v1',
      owner, dataDir, cwd: root, env: {}, descriptor, settingsRef,
      inspection: { version: 1, conflicts: [], adminPolicyHelper: true },
    }), (error) => (error.operationCode || error.code) === 'native_tls_policy_unresolved');
    // Original-environment presence is a refusal as well (values are never read or echoed).
    await assert.rejects(() => runNativeOperation({
      operation: 'native-lead-settings', launchArgs: [], endpoint: 'https://127.0.0.1:3466/native-lead/v1',
      owner, dataDir, cwd: root, env: { NODE_TLS_REJECT_UNAUTHORIZED: '0' }, descriptor, settingsRef,
      inspection: CLEAR_INSPECTION,
    }), (error) => (error.operationCode || error.code) === 'native_tls_settings_conflict');
  });

  it('a descriptor whose captured identity no longer matches is refused before any write', async () => {
    const { dataDir } = makeNativeDataDir();
    const owner = nativeOwner();
    const settingsRef = 'f'.repeat(32);
    const { descriptor } = await reserveNativeDescriptor({ dataDir, owner, settingsRef });
    const moved = { ...descriptor, attempt: { ...descriptor.attempt, ino: descriptor.attempt.ino + 1 } };
    await assert.rejects(() => runNativeOperation({
      operation: 'native-lead-settings', launchArgs: [], endpoint: 'https://127.0.0.1:3467/native-lead/v1',
      owner, dataDir, cwd: dataDir, env: {}, descriptor: moved, settingsRef, inspection: CLEAR_INSPECTION,
    }), (error) => (error.operationCode || error.code) === 'native_settings_descriptor_mismatch');
    assert.deepEqual(fs.readdirSync(descriptor.attempt.path), [],
      'a mismatched descriptor leaves the reserved container exactly as it was');
  });
});

describe('worker: adoption verifies the durable tuple and never deletes a survivor', () => {
  async function preparedFixture() {
    const { dataDir } = makeNativeDataDir();
    const owner = nativeOwner();
    const settingsRef = '1'.repeat(32);
    const { descriptor, attemptDir } = await reserveNativeDescriptor({ dataDir, owner, settingsRef });
    const result = await runNativeOperation({
      operation: 'native-lead-settings',
      launchArgs: ['--verbose'],
      endpoint: 'https://127.0.0.1:3470/native-lead/v1',
      owner,
      dataDir,
      cwd: dataDir,
      env: {},
      descriptor,
      settingsRef,
      inspection: CLEAR_INSPECTION,
    });
    return { dataDir, owner, settingsRef, attemptDir, result };
  }

  it('adoption returns the durable identity and the endpoint, with no original argv needed', async () => {
    const fixture = await preparedFixture();
    const adopted = await runNativeOperation({
      operation: 'adopt-native-lead-settings',
      dataDir: fixture.dataDir,
      owner: fixture.owner,
      fingerprint: fixture.result.fingerprint,
      settingsRef: fixture.settingsRef,
    });
    // The adopt result now also carries the WORKER-VERIFIED cleanup identity (directory
    // dev/ino/uid/mode plus the fixed file allowlist) so the host can discharge the files on the
    // explicit normal-exit path instead of reporting a silent no-op.
    assert.deepEqual(Object.keys(adopted).sort(), ['cleanup', 'endpoint', 'fingerprint', 'receipt', 'settingsRef']);
    assert.equal(adopted.cleanup.attemptDir, fixture.attemptDir);
    assert.equal(adopted.cleanup.dev, adopted.receipt.dev);
    assert.equal(adopted.cleanup.ino, adopted.receipt.ino);
    assert.deepEqual([...adopted.cleanup.files].sort(),
      ['ca.pem', 'client-cert.pem', 'client-key.pem', 'owner.json', 'settings.json']);
    assert.equal(adopted.endpoint, fixture.result.endpoint);
    assert.equal(adopted.fingerprint, fixture.result.fingerprint);
    assert.equal(adopted.receipt.attemptDir, fixture.attemptDir);
    assert.equal(JSON.stringify(adopted).includes('PRIVATE KEY'), false);
  });

  it('a mismatched fingerprint, owner or ref refuses and leaves every file in place', async () => {
    const fixture = await preparedFixture();
    const before = fs.readdirSync(fixture.attemptDir).sort();
    const bad = [
      { owner: fixture.owner, fingerprint: '0'.repeat(64), settingsRef: fixture.settingsRef },
      { owner: nativeOwner({ processGeneration: 99 }), fingerprint: fixture.result.fingerprint, settingsRef: fixture.settingsRef },
      { owner: nativeOwner({ providerThreadId: 'other-thread' }), fingerprint: fixture.result.fingerprint, settingsRef: fixture.settingsRef },
      { owner: fixture.owner, fingerprint: fixture.result.fingerprint, settingsRef: '2'.repeat(32) },
      { owner: fixture.owner, fingerprint: 'not-a-fingerprint', settingsRef: fixture.settingsRef },
    ];
    for (const input of bad) {
      await assert.rejects(() => runNativeOperation({
        operation: 'adopt-native-lead-settings',
        dataDir: fixture.dataDir,
        ...input,
      }), (error) => /native_settings_adopt_(failed|not_found)/.test(error.operationCode || error.code));
    }
    assert.deepEqual(fs.readdirSync(fixture.attemptDir).sort(), before, 'a failed adoption deletes nothing');
  });

  it('a tampered certificate or key half is caught by the re-derived fingerprint and key match', async () => {
    const fixture = await preparedFixture();
    const certPath = path.join(fixture.attemptDir, 'client-cert.pem');
    const original = fs.readFileSync(certPath);
    fs.writeFileSync(certPath, original.toString('utf8').replace('A', 'B'), { mode: 0o600 });
    await assert.rejects(() => runNativeOperation({
      operation: 'adopt-native-lead-settings',
      dataDir: fixture.dataDir,
      owner: fixture.owner,
      fingerprint: fixture.result.fingerprint,
      settingsRef: fixture.settingsRef,
    }), (error) => (error.operationCode || error.code) === 'native_settings_adopt_failed');
    // And a settings file whose generated env no longer names the attempt's own files is refused too.
    fs.writeFileSync(certPath, original, { mode: 0o600 });
    const settingsPath = path.join(fixture.attemptDir, 'settings.json');
    const settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
    settings.env.CLAUDE_CODE_CLIENT_KEY = '/elsewhere/client-key.pem';
    fs.writeFileSync(settingsPath, JSON.stringify(settings), { mode: 0o600 });
    await assert.rejects(() => runNativeOperation({
      operation: 'adopt-native-lead-settings',
      dataDir: fixture.dataDir,
      owner: fixture.owner,
      fingerprint: fixture.result.fingerprint,
      settingsRef: fixture.settingsRef,
    }), (error) => (error.operationCode || error.code) === 'native_settings_env_invalid');
    assert.equal(fs.existsSync(settingsPath), true, 'the surviving host keeps its files');
  });
});

// ---------------------------------------------------------------------------------------------
// Review corrections — exercised at the WORKER boundary.
// ---------------------------------------------------------------------------------------------

const nativeLeadSettingsClientMod = require('../lib/native-lead-settings-client');

function writeWorkerFixtureInspector(root, name = 'worker-fixture-inspector.js') {
  // ANCHORED protocol: one bounded request line in, one bounded line out, then stay alive
  // until the host closes stdin — that open stdin is what keeps the owned group an anchor.
  const script = [
    "let buffer = '';",
    "let started = false;",
    "process.stdin.on('data', (chunk) => {",
    "  if (started) return;",
    "  buffer += chunk.toString('utf8');",
    "  const newline = buffer.indexOf('\\n');",
    "  if (newline === -1) return;",
    "  started = true;",
    "  JSON.parse(buffer.slice(0, newline) || '{}');",
    "  process.stdout.write(JSON.stringify({ version: 1, conflicts: [], adminPolicyHelper: false }) + '\\n');",
    "});",
    "process.stdin.on('end', () => { process.exitCode = 0; });",
    'process.stdin.resume();',
  ].join('\n');
  const inspectorPath = path.join(root, name);
  fs.writeFileSync(inspectorPath, script, { mode: 0o600 });
  return inspectorPath;
}

/** Publish a COMPLETE foreign authority under its own dataDir (a second, independent CA). */
async function publishForeignAuthority(dataDir, settingsRef) {
  const candidate = nativeLeadTls.nativeLeadAuthorityCandidateDir({ dataDir, settingsRef });
  await fs.promises.mkdir(path.dirname(candidate), { recursive: true, mode: 0o700 });
  await fs.promises.mkdir(candidate, { mode: 0o700 });
  return nativeLeadTls.ensureNativeLeadAuthority({ dataDir, candidate });
}

async function prepareOneNativeAttempt({ launchArgs = [], env = {}, settingsRef, endpoint, cwd }) {
  const owner = nativeOwner();
  const { dataDir, root } = makeNativeDataDir();
  const { descriptor, attemptDir } = await reserveNativeDescriptor({ dataDir, owner, settingsRef });
  const result = await runNativeOperation({
    operation: 'native-lead-settings',
    launchArgs,
    endpoint,
    owner,
    dataDir,
    cwd: cwd || root,
    env,
    descriptor,
    settingsRef,
    inspection: CLEAR_INSPECTION,
  });
  return { owner, dataDir, root, attemptDir, result };
}

describe('worker: review corrections', () => {
  it('a valid payload reaches the assertions: the endpoint is a URL, only the three files are paths', async () => {
    const fixture = await prepareOneNativeAttempt({
      settingsRef: 'd'.repeat(32), endpoint: 'https://127.0.0.1:3481/native-lead/v1',
    });
    const settingsPath = fixture.result.receipt.settingsPath;
    const settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
    assert.equal(settings.env.ANTHROPIC_BASE_URL, fixture.result.endpoint);
    assert.equal(path.isAbsolute(settings.env.ANTHROPIC_BASE_URL), false,
      'the endpoint is an https URL, never a filesystem path — path.isAbsolute must not be applied to it');
    for (const key of ['CLAUDE_CODE_CLIENT_CERT', 'CLAUDE_CODE_CLIENT_KEY', 'NODE_EXTRA_CA_CERTS']) {
      assert.equal(path.isAbsolute(settings.env[key]), true, key);
      assert.equal(path.dirname(settings.env[key]), fixture.result.receipt.attemptDir, key);
    }
    // A NON-canonical BASE_URL is a grammar refusal, never a repaired value, and nothing is deleted.
    const tampered = { ...settings, env: { ...settings.env, ANTHROPIC_BASE_URL: 'not-a-url' } };
    fs.writeFileSync(settingsPath, JSON.stringify(tampered), { mode: 0o600 });
    await assert.rejects(() => runNativeOperation({
      operation: 'adopt-native-lead-settings',
      dataDir: fixture.dataDir,
      owner: fixture.owner,
      fingerprint: fixture.result.fingerprint,
      settingsRef: 'd'.repeat(32),
    }), (error) => (error.operationCode || error.code) === 'native_settings_env_invalid');
    assert.equal(fs.existsSync(settingsPath), true, 'a refused grammar never deletes the original files');
  });

  it('the ORIGINAL inline operand is byte-bounded BEFORE trim/parse', async () => {
    const padded = `${' '.repeat(2 * 1024 * 1024)}{}`;
    assert.equal(Buffer.byteLength(padded, 'utf8') > 2 * 1024 * 1024, true,
      'the fixture really is over the cap, so trimming it to "{}" would have shrunk it past the bound');
    const owner = nativeOwner();
    const settingsRef = 'e'.repeat(32);
    const { dataDir, root } = makeNativeDataDir();
    const { descriptor } = await reserveNativeDescriptor({ dataDir, owner, settingsRef });
    await assert.rejects(() => runNativeOperation({
      operation: 'native-lead-settings',
      launchArgs: ['--settings', padded],
      endpoint: 'https://127.0.0.1:3482/native-lead/v1',
      owner,
      dataDir,
      cwd: root,
      env: {},
      descriptor,
      settingsRef,
      inspection: CLEAR_INSPECTION,
    }), (error) => (error.operationCode || error.code) === 'native_settings_too_large');
    assert.equal(fs.existsSync(path.join(dataDir, 'native-lead-tls', 'authority.json')), false,
      'an over-cap operand is refused before any private material is published');
  });

  it('an exact empty final --settings loads NO explicit settings and reads no earlier file', async () => {
    const cases = [
      ['f'.repeat(32), ['--settings', '/nonexistent/inert-does-not-exist.json', '--settings', '']],
      ['1'.repeat(32), ['--settings=/nonexistent/inert-does-not-exist.json', '--settings=']],
    ];
    for (const [settingsRef, launchArgs] of cases) {
      const fixture = await prepareOneNativeAttempt({
        launchArgs, settingsRef, endpoint: 'https://127.0.0.1:3483/native-lead/v1',
      });
      const settings = JSON.parse(fs.readFileSync(fixture.result.receipt.settingsPath, 'utf8'));
      assert.deepEqual(Object.keys(settings), ['env'],
        'the base is {} — nothing was read from the earlier, shadowed (nonexistent) file');
      assert.deepEqual(Object.keys(settings.env).sort(),
        ['ANTHROPIC_BASE_URL', 'CLAUDE_CODE_CLIENT_CERT', 'CLAUDE_CODE_CLIENT_KEY', 'NODE_EXTRA_CA_CERTS']);
      // The EFFECTIVE occurrence is the empty one, and that is the occurrence that got replaced.
      assert.equal(fixture.result.launchArgs.includes(''), false, 'no empty operand survives into the argv');
      // Each SPELLING keeps its own shape: the two-token form replaces the operand and keeps the
      // `--settings` flag intact, while the equals form stays ONE token with the `--settings=` prefix.
      const last = fixture.result.launchArgs[fixture.result.launchArgs.length - 1];
      if (launchArgs[launchArgs.length - 1] === '') {
        assert.equal(last, fixture.result.receipt.settingsPath, 'two-token form: the operand is the path');
        assert.equal(fixture.result.launchArgs[fixture.result.launchArgs.length - 2], '--settings');
      } else {
        assert.equal(last, `--settings=${fixture.result.receipt.settingsPath}`,
          'equals form: the prefix and the generated path stay one token');
      }
    }
  });

  it('a SECURE NODE_TLS_REJECT_UNAUTHORIZED=1 is preserved and allowed; only 0 conflicts', async () => {
    const allowed = await prepareOneNativeAttempt({
      settingsRef: '2'.repeat(32),
      endpoint: 'https://127.0.0.1:3484/native-lead/v1',
      env: { NODE_TLS_REJECT_UNAUTHORIZED: '1' },
    });
    assert.equal(allowed.result.settingsRef, '2'.repeat(32), 'a secure explicit value is not a conflict');

    const owner = nativeOwner();
    const settingsRef = '3'.repeat(32);
    const { dataDir, root } = makeNativeDataDir();
    const { descriptor } = await reserveNativeDescriptor({ dataDir, owner, settingsRef });
    await assert.rejects(() => runNativeOperation({
      operation: 'native-lead-settings',
      launchArgs: [],
      endpoint: 'https://127.0.0.1:3485/native-lead/v1',
      owner,
      dataDir,
      cwd: root,
      env: { NODE_TLS_REJECT_UNAUTHORIZED: '0' },
      descriptor,
      settingsRef,
      inspection: CLEAR_INSPECTION,
    }), (error) => (error.operationCode || error.code) === 'native_tls_settings_conflict',
    'the disabling value is still refused');
  });

  it('adoption refuses a wrong-mode attempt, a foreign CA copy and a wrong-role leaf, deleting nothing', async () => {
    const fixture = await prepareOneNativeAttempt({
      settingsRef: '4'.repeat(32), endpoint: 'https://127.0.0.1:3486/native-lead/v1',
    });
    const { attemptDir } = fixture;
    const adopt = () => runNativeOperation({
      operation: 'adopt-native-lead-settings',
      dataDir: fixture.dataDir,
      owner: fixture.owner,
      fingerprint: fixture.result.fingerprint,
      settingsRef: '4'.repeat(32),
    });
    const before = fs.readdirSync(attemptDir).sort();
    assert.equal((await adopt()).receipt.attemptDir, attemptDir, 'the positive control adopts cleanly');

    // (a) A widened attempt DIRECTORY mode is refused, and the files are untouched.
    fs.chmodSync(attemptDir, 0o755);
    await assert.rejects(adopt, (error) => (error.operationCode || error.code) === 'native_settings_adopt_failed');
    fs.chmodSync(attemptDir, 0o700);

    // (b) A foreign CA copy no longer chains to this attempt's client leaf.
    const foreignDir = makeNativeDataDir();
    const foreign = await publishForeignAuthority(foreignDir.dataDir, '9'.repeat(32));
    const caPath = path.join(attemptDir, 'ca.pem');
    const caOriginal = fs.readFileSync(caPath);
    fs.writeFileSync(caPath, foreign.caPem, { mode: 0o600 });
    await assert.rejects(adopt, (error) => (error.operationCode || error.code) === 'native_settings_adopt_failed');
    fs.writeFileSync(caPath, caOriginal, { mode: 0o600 });

    // (c) A wrong-ROLE leaf: the SERVER half of the same authority is a real cA=false/pathLength-
    // omitted certificate, but it carries serverAuth — refused, never accepted as a client identity.
    const authority = await nativeLeadTls.loadNativeLeadAuthority({ dataDir: fixture.dataDir });
    assert.throws(() => nativeLeadTls.validateNativeLeadClientCertificate({
      certPem: authority.serverCertPem, caPem: authority.caPem,
    }), (error) => error.code === 'native_tls_authority_invalid');
    const clientCertPem = fs.readFileSync(path.join(attemptDir, 'client-cert.pem'), 'utf8');
    assert.equal(nativeLeadTls.validateNativeLeadClientCertificate({
      certPem: clientCertPem, caPem: fs.readFileSync(caPath, 'utf8'),
    }).fingerprint, fixture.result.fingerprint, 'the real client leaf passes the same validator');
    // Every refusal above deleted nothing.
    assert.deepEqual(fs.readdirSync(attemptDir).sort(), before);
    assert.equal((await adopt()).receipt.attemptDir, attemptDir, 'the restored attempt still adopts');
  });
});

describe('host client: COLD START from an empty dataDir', () => {
  it('the client creates native-lead-tls/ itself, then prepares, commits and releases', async () => {
    // Nothing here pre-seeds the private tree: no TLS helper ran, so `<dataDir>` contains only the
    // empty `data` directory. Reserving a candidate under a `native-lead-tls/` that does not exist yet
    // used to fail ENOENT — the regression this test pins.
    const { root, dataDir } = makeNativeDataDir();
    assert.deepEqual(fs.readdirSync(dataDir), [], 'the dataDir really starts empty');
    const inspectorPath = writeWorkerFixtureInspector(root);
    const pool = launchPlanPoolMod.createLaunchPlanPool({ poolSize: 1 });
    const client = nativeLeadSettingsClientMod.createNativeLeadSettingsClient({
      pool, dataDir, inspectorPath, execPath: process.execPath,
    });
    try {
      const owner = nativeOwner({ ctmSessionId: 'worker-cold-start' });
      const prepared = await client.prepare({
        launchArgs: ['--verbose'],
        endpoint: 'https://127.0.0.1:3487/native-lead/v1',
        owner,
        cwd: root,
        env: { HOME: root },
      });
      assert.equal(prepared.ok, true, JSON.stringify(prepared));
      assert.equal(fs.statSync(path.join(dataDir, 'native-lead-tls')).mode & 0o777, 0o700);
      for (const name of ['owner.json', 'settings.json', 'ca.pem', 'client-cert.pem', 'client-key.pem']) {
        assert.equal(fs.statSync(path.join(prepared.lease.receipt.attemptDir, name)).mode & 0o777, 0o600, name);
      }
      const released = await prepared.lease.release();
      assert.deepEqual(released, { ok: true, filesRemoved: true });
      assert.equal(fs.existsSync(prepared.lease.receipt.attemptDir), false);
      assert.equal((await client.drain()).ok, true);
    } finally {
      await client.close();
      await pool.close();
    }
  });

  it('a 0755 application root is accepted, while an unsafe GENERATED parent is refused', async () => {
    const outer = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-native-lead-root-'));
    fixtureRoots.add(outer);
    const dataDir = path.join(outer, 'data');
    fs.mkdirSync(dataDir, { mode: 0o700 });
    // A real install may hand this module a 0755 root: readable/executable by others, writable by
    // nobody else. It must be ACCEPTED (and never chmod'd).
    fs.chmodSync(dataDir, 0o755);
    const inspectorPath = writeWorkerFixtureInspector(outer);
    const pool = launchPlanPoolMod.createLaunchPlanPool({ poolSize: 1 });
    const client = nativeLeadSettingsClientMod.createNativeLeadSettingsClient({
      pool, dataDir, inspectorPath, execPath: process.execPath,
    });
    try {
      const prepared = await client.prepare({
        launchArgs: [],
        endpoint: 'https://127.0.0.1:3488/native-lead/v1',
        owner: nativeOwner({ ctmSessionId: 'worker-mode-root' }),
        cwd: outer,
        env: { HOME: outer },
      });
      assert.equal(prepared.ok, true, JSON.stringify(prepared));
      assert.equal(fs.statSync(dataDir).mode & 0o777, 0o755, 'the original root is never chmod\'d');
      assert.equal(fs.statSync(path.join(dataDir, 'native-lead-tls')).mode & 0o777, 0o700,
        'GENERATED descendants are strictly 0700');
      await prepared.lease.release();
    } finally {
      await client.close();
      await pool.close();
    }

    // An EXISTING generated parent with a widened mode is a refusal — never a chmod, never a write.
    const widened = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-native-lead-widened-'));
    fixtureRoots.add(widened);
    const widenedData = path.join(widened, 'data');
    fs.mkdirSync(widenedData, { mode: 0o700 });
    fs.mkdirSync(path.join(widenedData, 'native-lead-tls'), { mode: 0o700 });
    fs.chmodSync(path.join(widenedData, 'native-lead-tls'), 0o777);
    const secondPool = launchPlanPoolMod.createLaunchPlanPool({ poolSize: 1 });
    const secondClient = nativeLeadSettingsClientMod.createNativeLeadSettingsClient({
      pool: secondPool, dataDir: widenedData, inspectorPath, execPath: process.execPath,
    });
    try {
      const refused = await secondClient.prepare({
        launchArgs: [],
        endpoint: 'https://127.0.0.1:3489/native-lead/v1',
        owner: nativeOwner({ ctmSessionId: 'worker-mode-generated' }),
        cwd: widened,
        env: { HOME: widened },
      });
      // The REAL typed outcome: an unsafe generated parent is refused by the reservation itself, i.e. a
      // resolved `{ ok: false, code: 'native_settings_reserve_failed' }` — never a thrown value, and never
      // a fabricated `null` that only a swallowed error could have produced.
      assert.equal(refused && refused.ok, false, JSON.stringify(refused));
      assert.equal(refused.code, 'native_settings_reserve_failed',
        'the typed refusal comes from the reservation itself, before any write');
      assert.equal(fs.statSync(path.join(widenedData, 'native-lead-tls')).mode & 0o777, 0o777,
        'the unsafe mode is reported, never silently repaired');
      assert.equal(fs.existsSync(path.join(widenedData, 'native-lead-tls', 'authority.json')), false,
        'nothing was published into the unsafe parent');
      assert.equal((await secondClient.drain()).ok, true, 'a refusal leaves no retained obligation');
    } finally {
      // ALWAYS join BOTH owned handles, even when an assertion above fails: the POOL owns the worker
      // thread, and an unjoined pool leaks it into the next file (measured: one leftover worker thread).
      await secondClient.close().catch(() => undefined);
      await secondPool.close().catch(() => undefined);
    }
  });
});

describe('worker: the attempt is re-proved AFTER the awaited crypto', () => {
  it('an attempt REMOVED before the operation is refused and never recreated', async () => {
    const owner = nativeOwner();
    const settingsRef = 'a'.repeat(32);
    const { dataDir, root } = makeNativeDataDir();
    const { descriptor, attemptDir } = await reserveNativeDescriptor({ dataDir, owner, settingsRef });
    fs.rmSync(attemptDir, { recursive: true, force: true });
    await assert.rejects(() => runNativeOperation({
      operation: 'native-lead-settings',
      launchArgs: [],
      endpoint: 'https://127.0.0.1:3499/native-lead/v1',
      owner,
      dataDir,
      cwd: root,
      env: {},
      descriptor,
      settingsRef,
      inspection: CLEAR_INSPECTION,
    }), (error) => (error.operationCode || error.code) === 'native_settings_descriptor_mismatch');
    assert.equal(fs.existsSync(attemptDir), false,
      'a removed attempt is NOT recreated by the preparation');
  });

  it('an attempt REPLACED by a different inode receives no writes and is refused', async () => {
    const owner = nativeOwner();
    const settingsRef = 'b'.repeat(32);
    const { dataDir, root } = makeNativeDataDir();
    const { descriptor, attemptDir } = await reserveNativeDescriptor({ dataDir, owner, settingsRef });
    // A REPLACEMENT with a different inode: made while the original still exists, then renamed over
    // it. rm-then-mkdir is not one on ext4, which hands the freed inode number straight back (measured:
    // 2 of 3 rm/mkdir pairs reused it).
    const replacement = `${attemptDir}.replacement`;
    fs.mkdirSync(replacement, { mode: 0o700 });
    const originalIno = fs.statSync(attemptDir).ino;
    fs.rmSync(attemptDir, { recursive: true, force: true });
    fs.renameSync(replacement, attemptDir);
    assert.notEqual(fs.statSync(attemptDir).ino, originalIno, 'precondition: the replacement really is a different inode');
    await assert.rejects(() => runNativeOperation({
      operation: 'native-lead-settings',
      launchArgs: [],
      endpoint: 'https://127.0.0.1:3500/native-lead/v1',
      owner,
      dataDir,
      cwd: root,
      env: {},
      descriptor,
      settingsRef,
      inspection: CLEAR_INSPECTION,
    }), (error) => (error.operationCode || error.code) === 'native_settings_descriptor_mismatch');
    assert.deepEqual(fs.readdirSync(attemptDir), [],
      'the replacement directory received NO generated files');
  });

  it('a chain widened BEFORE the call is refused pre-crypto, before any private material', async () => {
    const owner = nativeOwner();
    const settingsRef = 'c'.repeat(32);
    const { dataDir, root } = makeNativeDataDir();
    const { descriptor, attemptDir } = await reserveNativeDescriptor({ dataDir, owner, settingsRef });
    // The attempt directory itself keeps the exact captured identity (so the descriptor check passes),
    // while a generated ANCESTOR is widened. A widened parent needs no authority material to
    // detect, so the READ-ONLY chain proof that now runs BEFORE the awaited crypto is what refuses this
    // case — before `ensureNativeLeadAuthority` publishes or mints anything. The sibling test below
    // covers the genuine POST-crypto case (an ancestor widened while the crypto is in flight); this one
    // must NOT be read as evidence for that check.
    const ancestor = path.dirname(attemptDir);
    fs.chmodSync(ancestor, 0o777);
    await assert.rejects(() => runNativeOperation({
      operation: 'native-lead-settings',
      launchArgs: [],
      endpoint: 'https://127.0.0.1:3501/native-lead/v1',
      owner,
      dataDir,
      cwd: root,
      env: {},
      descriptor,
      settingsRef,
      inspection: CLEAR_INSPECTION,
    }), (error) => (error.operationCode || error.code) === 'native_tls_private_path_invalid');
    assert.deepEqual(fs.readdirSync(attemptDir), [], 'nothing was published into the attempt');
    assert.equal(fs.existsSync(path.join(dataDir, 'native-lead-tls', 'authority.json')), false,
      'and refused BEFORE the authority was published');
    fs.chmodSync(ancestor, 0o700);
  });

  it('the chain is re-proved AFTER the awaited crypto: an ancestor widened mid-call is still caught', async () => {
    const owner = nativeOwner();
    const settingsRef = 'e'.repeat(32);
    const { dataDir, root } = makeNativeDataDir();
    const { descriptor, attemptDir } = await reserveNativeDescriptor({ dataDir, owner, settingsRef });
    // A VALIDLY published shared authority already exists: a refusal must never delete or invalidate it
    // (there is no shared-authority cleanup on this path).
    await publishForeignAuthority(dataDir, 'f'.repeat(32));
    const before = nativeLeadTls.loadNativeLeadAuthority({ dataDir });

    const pending = nativeLeadSettings.prepareNativeLeadSettings({
      launchArgs: [],
      endpoint: 'https://127.0.0.1:3502/native-lead/v1',
      owner,
      dataDir,
      cwd: root,
      env: {},
      descriptor,
      settingsRef,
      inspection: CLEAR_INSPECTION,
    });
    // The FIRST await inside the call is the REAL crypto (authority publication + client keygen), so
    // widening a generated ancestor HERE lands after the pre-crypto proof and before the post-await
    // re-proof. Plain JS async ordering: no sleep, no timer, no wall-clock assumption.
    fs.chmodSync(path.dirname(attemptDir), 0o777);
    try {
      await assert.rejects(() => pending,
        (error) => (error.operationCode || error.code) === 'native_tls_private_path_invalid');
    } finally {
      fs.chmodSync(path.dirname(attemptDir), 0o700);
    }
    assert.deepEqual(fs.readdirSync(attemptDir), [],
      'the mid-call widening is caught BEFORE any generated file is written');
    assert.equal(nativeLeadTls.loadNativeLeadAuthority({ dataDir }).authorityFingerprint,
      before.authorityFingerprint, 'the validly published shared authority is untouched, never deleted');
  });
});

// The reserving parent keeps a read-only fd on each reserved directory, so a same-path
// replacement cannot be handed the same inode (ext4 reuses it on the next mkdir). REAL client path.
const FD_LINUX_ONLY = process.platform !== 'linux' && 'linux-only: /proc/self/fd';

function makeFdRoot() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-native-lead-fd-'));
  fixtureRoots.add(root);
  const dataDir = path.join(root, 'data');
  fs.mkdirSync(dataDir, { mode: 0o700 });
  const inspectorPath = path.join(root, 'inspector.js');
  fs.writeFileSync(inspectorPath, [
    "let buffer = ''; let started = false;",
    "process.stdin.on('data', (chunk) => {",
    '  if (started) return;',
    "  buffer += chunk.toString('utf8');",
    "  if (buffer.indexOf('\\n') === -1) return;",
    '  started = true;',
    "  process.stdout.write(JSON.stringify({ version: 1, conflicts: [], adminPolicyHelper: false }) + '\\n');",
    '});',
    "process.stdin.on('end', () => { process.exitCode = 0; });",
    'process.stdin.resume();',
  ].join('\n'), { mode: 0o600 });
  return { root, dataDir, inspectorPath };
}

function makeFdClient({ dataDir, inspectorPath }) {
  const pool = launchPlanPoolMod.createLaunchPlanPool({ poolSize: 1 });
  const client = nativeLeadSettingsClientMod.createNativeLeadSettingsClient({ pool, dataDir, inspectorPath, execPath: process.execPath });
  return { pool, client };
}

let fdCounter = 0;
function prepareFd(client, root, label) {
  fdCounter += 1;
  return client.prepare({
    launchArgs: [],
    endpoint: 'https://127.0.0.1:3490/native-lead/v1',
    owner: { ctmSessionId: `worker-${label}-${fdCounter}`, processGeneration: 1, providerThreadId: `worker-thread-${fdCounter}` },
    cwd: root,
    env: { HOME: root },
  });
}

/** Number of this process's open fds that resolve to a path under `dir` (live or "(deleted)"). */
function fdsUnder(dir) {
  let count = 0;
  for (const name of fs.readdirSync('/proc/self/fd')) {
    let target;
    try { target = fs.readlinkSync(path.join('/proc/self/fd', name)); } catch { continue; }
    if (target === dir || target.startsWith(`${dir}${path.sep}`)) count += 1;
  }
  return count;
}

describe('reserved directory fd', () => {
  it('a same-path replacement gets a different inode and the guarded cleanup refuses it (x20)', async () => {
    const fixture = makeFdRoot();
    const { pool, client } = makeFdClient(fixture);
    const reused = [];
    try {
      for (let i = 0; i < 20; i += 1) {
        const prepared = await prepareFd(client, fixture.root, 'replace');
        assert.equal(prepared.ok, true, JSON.stringify(prepared));
        const dir = prepared.lease.receipt.attemptDir;
        const original = fs.lstatSync(dir);
        try {
          fs.rmSync(dir, { recursive: true });
          fs.mkdirSync(dir, { mode: 0o700 });
          const replacement = fs.lstatSync(dir);
          // (i): the replacement cannot take over the inode of the directory the parent holds open.
          if (replacement.ino === original.ino) reused.push(i);
          assert.notEqual(replacement.ino, original.ino, `iteration ${i}: the replacement reused inode ${original.ino}`);
          // (ii) the guarded cleanup refuses to remove it as "ours".
          const released = await prepared.lease.release();
          assert.equal(released.ok, false, `iteration ${i}: ${JSON.stringify(released)}`);
          assert.equal(released.code, nativeLeadSettingsClientMod.NATIVE_LEAD_SETTINGS_CLIENT_CODES.CLEANUP_DEFERRED);
          assert.equal(fs.existsSync(dir), true, `iteration ${i}: the replacement must not have been removed`);
        } finally {
          // This fixture OWNS the replacement directory it created. Remove it and release the SAME
          // lease AGAIN so the deferred cleanup discharges its reserved-directory handle -- otherwise
          // one handle leaks per iteration and Node's GC reports an uncaught FileHandle close. The
          // retry is safe: release() resets its `releasing` flag in its own finally, and cleanup here
          // runs even when an assertion above threw (never a catch-and-ignore).
          fs.rmSync(dir, { recursive: true, force: true });
          const discharged = await prepared.lease.release();
          assert.equal(discharged.ok, true, `iteration ${i}: the release must discharge once the replacement is gone (${JSON.stringify(discharged)})`);
          if (process.platform === 'linux') {
            assert.equal(fdsUnder(fixture.dataDir), 0, `iteration ${i}: the reserved-directory fd must be discharged`);
          }
        }
      }
    } finally {
      await client.close().catch(() => undefined);
      await pool.close().catch(() => undefined);
    }
    assert.deepEqual(reused, []);
  });

  it('no fd remains after a verified cleanup and a lease release', { skip: FD_LINUX_ONLY }, async () => {
    const fixture = makeFdRoot();
    const { pool, client } = makeFdClient(fixture);
    try {
      assert.equal(fdsUnder(fixture.dataDir), 0);
      const prepared = await prepareFd(client, fixture.root, 'release');
      assert.equal(prepared.ok, true, JSON.stringify(prepared));
      assert.ok(fdsUnder(fixture.dataDir) >= 1, 'the live reservation holds the attempt directory open');
      const released = await prepared.lease.release();
      assert.deepEqual(released, { ok: true, filesRemoved: true });
      assert.equal(fdsUnder(fixture.dataDir), 0, 'release closed every reserved-directory fd');
      assert.equal((await client.drain()).ok, true);
      // idempotent
      await prepared.lease.release();
      await client.close();
      assert.equal(fdsUnder(fixture.dataDir), 0);
    } finally {
      await client.close().catch(() => undefined);
      await pool.close().catch(() => undefined);
    }
  });

  it('no fd remains after a failed reserve (second reservation cannot be created)',
    { skip: FD_LINUX_ONLY || (process.getuid && process.getuid() === 0 && 'root ignores directory modes') },
    async () => {
      const fixture = makeFdRoot();
      // native-lead-tls exists as a valid 0500 generated parent: the attempt directory reserves, then
      // the authority-candidate mkdir inside it fails (EACCES).
      const tlsDir = path.join(fixture.dataDir, 'native-lead-tls');
      fs.mkdirSync(tlsDir, { mode: 0o700 });
      fs.chmodSync(tlsDir, 0o500);
      const { pool, client } = makeFdClient(fixture);
      try {
        const prepared = await prepareFd(client, fixture.root, 'fail');
        assert.equal(prepared.ok, false, JSON.stringify(prepared));
        assert.equal(prepared.code, 'native_settings_reserve_failed');
        assert.equal(fdsUnder(fixture.dataDir), 0, 'the unwound attempt handle was closed');
        assert.equal((await client.drain()).ok, true);
      } finally {
        fs.chmodSync(tlsDir, 0o700);
        await client.close().catch(() => undefined);
        await pool.close().catch(() => undefined);
      }
    });
});

// ---------------------------------------------------------------------------------------------
// The launch
// plan resolves the GitHub account ONLY after the final resume cwd and the project config are known,
// from the TOKEN-FREE inputs the caller captured -- pure selector + bounded read-only origin probe,
// no DB, no GitHub API, no login -- and the resolved reference rides the plan AND its fingerprint so
// a warm reuse or plan replacement can never silently reuse a different binding. `maintenanceOnly`
// (a warm refresh) never resolves an account at all.
// ---------------------------------------------------------------------------------------------
const GH_ACCOUNT_A = '11111111-1111-4111-8111-111111111111';
const GH_ACCOUNT_B = '22222222-2222-4222-8222-222222222222';
const GH_MACHINE_ID = 'MINTED-1';
const GH_HELPER = '/Users/x/.memda/bin/ctm-gh-credential';

// The machine-default world: `bindings.projects` is EMPTY on purpose, so the pure selector needs no
// project key and this case spawns no origin probe child at all.
function githubLaunchInputs(overrides = {}) {
  return {
    enabled: true,
    ctmSessionId: 'ctm-1',
    machineId: GH_MACHINE_ID,
    ownerMachineId: GH_MACHINE_ID,
    world: {
      revision: 7,
      accounts: [
        { accountId: GH_ACCOUNT_A, login: 'acme-a', enabled: true, machineId: GH_MACHINE_ID },
        { accountId: GH_ACCOUNT_B, login: 'acme-b', enabled: true, machineId: GH_MACHINE_ID },
      ],
      bindings: { machine: GH_ACCOUNT_A, projects: {} },
    },
    explicitAccountId: null,
    desiredSetting: null,
    helperPath: GH_HELPER,
    binDir: '/Users/x/.memda/bin',
    ...overrides,
  };
}

test('the worker resolves the machine-default account into the plan (token-free, no DB, no child)', async () => {
  const dir = makeTempDir();
  const plan = await launchPlanWorker.prepareLaunchPlan(baseSpec(dir, {
    githubLaunchEnabled: true,
    githubLaunchInputs: githubLaunchInputs(),
  }));
  assert.equal(plan.githubLaunchEnabled, true);
  assert.equal(plan.githubSelection.accountId, GH_ACCOUNT_A);
  assert.equal(plan.githubSelection.source, 'machine');
  assert.equal(plan.githubSelection.login, 'acme-a');
  assert.equal(plan.githubSelection.revision, 7);
  assert.equal(plan.githubSelection.machineId, GH_MACHINE_ID);
  // The helper path is the TRUSTED owned one from the inputs -- never a resolved native gh.
  assert.equal(plan.githubSelection.helperPath, GH_HELPER);
  assert.equal(plan.githubLaunchInputs.machineId, GH_MACHINE_ID);
});

test('the account reference rides the plan fingerprint (A and B can never share one)', async () => {
  const dir = makeTempDir();
  const planForA = await launchPlanWorker.prepareLaunchPlan(baseSpec(dir, {
    githubLaunchEnabled: true,
    githubLaunchInputs: githubLaunchInputs({ explicitAccountId: GH_ACCOUNT_A }),
  }));
  const planForASecond = await launchPlanWorker.prepareLaunchPlan(baseSpec(dir, {
    githubLaunchEnabled: true,
    githubLaunchInputs: githubLaunchInputs({ explicitAccountId: GH_ACCOUNT_A }),
  }));
  const planForB = await launchPlanWorker.prepareLaunchPlan(baseSpec(dir, {
    githubLaunchEnabled: true,
    githubLaunchInputs: githubLaunchInputs({ explicitAccountId: GH_ACCOUNT_B }),
  }));
  assert.equal(planForA.configFingerprint, planForASecond.configFingerprint, 'same binding ⇒ same plan fingerprint');
  assert.notEqual(planForA.configFingerprint, planForB.configFingerprint, 'account A and account B must not share a plan');
  assert.equal(planForA.githubSelection.source, 'session');
  assert.equal(planForB.githubSelection.accountId, GH_ACCOUNT_B);
});

test('an unknown explicit selector refuses the plan with its own code, never a fallback', async () => {
  const dir = makeTempDir();
  await assert.rejects(
    () => launchPlanWorker.prepareLaunchPlan(baseSpec(dir, {
      githubLaunchEnabled: true,
      githubLaunchInputs: githubLaunchInputs({ explicitAccountId: '33333333-3333-4333-8333-333333333333' }),
    })),
    (error) => error && error.code === 'account_unknown',
  );
});

test('a plan with no github inputs is the untouched zero-account path', async () => {
  const dir = makeTempDir();
  const plan = await launchPlanWorker.prepareLaunchPlan(baseSpec(dir, {}));
  assert.equal(plan.githubLaunchEnabled, false);
  assert.equal(plan.githubLaunchInputs, null);
  assert.equal(plan.githubSelection, null);
});

test('a maintenance-only warm refresh never resolves (or reads) an account', async () => {
  const dir = makeTempDir();
  const plan = await launchPlanWorker.prepareLaunchPlan(baseSpec(dir, {
    maintenanceOnly: true,
    githubLaunchEnabled: true,
    githubLaunchInputs: githubLaunchInputs(),
  }));
  assert.equal(plan.githubLaunchEnabled, true, 'the host still reports that GitHub is enabled here');
  assert.equal(plan.githubLaunchInputs, null, 'a warm refresh carries no resolved inputs');
  assert.equal(plan.githubSelection, null, 'a warm refresh never selects an account');
});

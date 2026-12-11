'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  ArtifactAuthority,
  installDefaultArtifactAuthorityFromBootstrap,
} = require('../lib/artifact-authority');
const { RuntimeProcessPool } = require('../lib/runtime-process-pool');
const { WorkerThreadPool } = require('../lib/worker-thread-pool');

const WITNESS_PURPOSE = 'memda.goal.local-witness.v1';
const BEFORE_DIGEST = '1'.repeat(64);
const AFTER_DIGEST = '2'.repeat(64);

function witnessPayload(authority, overrides = {}) {
  return {
    schemaVersion: 1,
    purpose: WITNESS_PURPOSE,
    kid: authority.kid,
    authorityEpoch: authority.authorityEpoch,
    goalId: 'goal-witness-test',
    contractVersion: 3,
    objectiveHash: 'a'.repeat(64),
    attemptNo: 2,
    providerRunId: 'provider-run-witness',
    toolCallId: 'tool-call-witness',
    projectRoot: '/tmp/memda-witness-project',
    path: 'src/sum.js',
    operation: 'modify',
    before: { exists: true, digest: BEFORE_DIGEST },
    after: { exists: true, digest: AFTER_DIGEST },
    ...overrides,
  };
}

function witnessContext(payload, overrides = {}) {
  return {
    goalId: payload.goalId,
    contractVersion: payload.contractVersion,
    objectiveHash: payload.objectiveHash,
    attemptNo: payload.attemptNo,
    providerRunId: payload.providerRunId,
    toolCallId: payload.toolCallId,
    projectRoot: payload.projectRoot,
    ...overrides,
  };
}

test('Memda artifact authority preserves one generation across bounded worker bootstrap', () => {
  const authority = new ArtifactAuthority({
    authorityEpoch: 'auth_11111111-1111-4111-8111-111111111111',
  });
  const bootstrap = authority.workerBootstrap();
  const workerAuthority = ArtifactAuthority.fromWorkerBootstrap(bootstrap);
  assert.equal(workerAuthority.kid, authority.kid);
  assert.equal(workerAuthority.authorityEpoch, authority.authorityEpoch);
  assert.equal(workerAuthority.publicDescriptor({ instanceTag: 'dev' }).publicKeySpkiDer,
    authority.publicDescriptor({ instanceTag: 'dev' }).publicKeySpkiDer);
  assert.equal(JSON.stringify(authority.readinessSnapshot()).includes(bootstrap.privateKeyPkcs8Der), false);
});

test('local goal witness normalizes, signs, and verifies its fixed canonical projection', () => {
  const { normalizeLocalWitnessPayload, signLocalWitness, verifyLocalWitness } = require('../lib/goal-local-witness');
  const authority = new ArtifactAuthority({ authorityEpoch: 'auth_local_witness_test' });
  const payload = witnessPayload(authority, { path: 'src\\sum.js' });
  const normalized = normalizeLocalWitnessPayload(payload);
  const receipt = signLocalWitness(payload, { authority });

  assert.equal(normalized.path, 'src/sum.js');
  assert.deepEqual(Object.keys(normalized), [
    'schemaVersion', 'purpose', 'kid', 'authorityEpoch', 'goalId', 'contractVersion',
    'objectiveHash', 'attemptNo', 'providerRunId', 'toolCallId', 'projectRoot', 'path',
    'operation', 'before', 'after',
  ]);
  assert.deepEqual(Object.keys(receipt), [...Object.keys(normalized), 'signature']);
  assert.equal(verifyLocalWitness(receipt, {
    authority,
    context: witnessContext(normalized, { path: 'src/sum.js' }),
  }).ok, true);
  assert.equal(Buffer.from(receipt.signature, 'base64').length, 64);
  assert.equal(JSON.stringify(receipt).includes('privateKey'), false);
  assert.equal(JSON.stringify(receipt).includes('provider token'), false);

  for (const validTransition of [
    {
      operation: 'create',
      before: { exists: false, digest: null },
      after: { exists: true, digest: AFTER_DIGEST },
    },
    {
      operation: 'delete',
      before: { exists: true, digest: BEFORE_DIGEST },
      after: { exists: false, digest: null },
    },
    {
      operation: 'read',
      before: { exists: true, digest: BEFORE_DIGEST },
      after: { exists: true, digest: BEFORE_DIGEST },
    },
  ]) {
    const transitioned = { ...payload, ...validTransition };
    const transitionedReceipt = signLocalWitness(transitioned, { authority });
    assert.equal(verifyLocalWitness(transitionedReceipt, {
      authority,
      context: witnessContext(transitioned),
    }).ok, true);
  }

  const reordered = Object.fromEntries(Object.entries(payload).reverse());
  reordered.before = Object.fromEntries(Object.entries(payload.before).reverse());
  reordered.after = Object.fromEntries(Object.entries(payload.after).reverse());
  assert.equal(signLocalWitness(reordered, { authority }).signature, receipt.signature);
});

test('local goal witness crosses worker bootstrap and resolves the default authority dynamically', () => {
  const { signLocalWitness, verifyLocalWitness } = require('../lib/goal-local-witness');
  const authority = new ArtifactAuthority({ authorityEpoch: 'auth_worker_witness_test' });
  const workerAuthority = ArtifactAuthority.fromWorkerBootstrap(JSON.parse(JSON.stringify(authority.workerBootstrap())));
  const payload = witnessPayload(authority);
  const hostReceipt = signLocalWitness(payload, { authority });
  const workerReceipt = signLocalWitness(witnessPayload(workerAuthority), { authority: workerAuthority });
  assert.equal(workerReceipt.signature, hostReceipt.signature);
  assert.deepEqual(verifyLocalWitness(hostReceipt, {
    authority: workerAuthority,
    context: witnessContext(payload),
  }), { ok: true, payload: witnessPayload(authority) });

  const authorityModule = require('../lib/artifact-authority');
  const originalBootstrap = authorityModule.defaultArtifactAuthority.workerBootstrap();
  const replacement = new ArtifactAuthority({ authorityEpoch: 'auth_dynamic_witness_test' });
  try {
    installDefaultArtifactAuthorityFromBootstrap(replacement.workerBootstrap());
    const dynamicReceipt = signLocalWitness({
      schemaVersion: 1,
      purpose: WITNESS_PURPOSE,
      goalId: 'goal-dynamic',
      contractVersion: 1,
      objectiveHash: 'b'.repeat(64),
      attemptNo: 1,
      providerRunId: 'run-dynamic',
      toolCallId: 'tool-dynamic',
      projectRoot: '/tmp/dynamic-witness-project',
      path: 'result.js',
      operation: 'create',
      before: { exists: false, digest: null },
      after: { exists: true, digest: AFTER_DIGEST },
    });
    assert.equal(dynamicReceipt.kid, replacement.kid);
    assert.equal(dynamicReceipt.authorityEpoch, replacement.authorityEpoch);
    assert.equal(verifyLocalWitness(dynamicReceipt, {
      context: witnessContext(dynamicReceipt),
    }).ok, true);
  } finally {
    installDefaultArtifactAuthorityFromBootstrap(originalBootstrap);
  }
});

test('local goal witness verification rejects tampering, foreign authority, replay context, and artifact grants', () => {
  const { signLocalWitness, verifyLocalWitness } = require('../lib/goal-local-witness');
  const authority = new ArtifactAuthority({ authorityEpoch: 'auth_verify_witness_test' });
  const payload = witnessPayload(authority);
  const receipt = signLocalWitness(payload, { authority });
  const context = witnessContext(payload);
  const otherAuthority = new ArtifactAuthority();
  const wrongEpochAuthority = ArtifactAuthority.fromWorkerBootstrap({
    ...authority.workerBootstrap(), authorityEpoch: 'auth_wrong_epoch',
  });

  const tampered = { ...receipt, after: { ...receipt.after, digest: '3'.repeat(64) } };
  assert.equal(verifyLocalWitness(tampered, { authority, context }).ok, false);
  assert.equal(verifyLocalWitness(receipt, { authority: otherAuthority, context }).ok, false);
  assert.equal(verifyLocalWitness(receipt, { authority: wrongEpochAuthority, context }).ok, false);
  assert.equal(verifyLocalWitness(receipt, {
    authority, context: { ...context, goalId: 'other-goal' },
  }).ok, false);
  assert.equal(verifyLocalWitness(receipt, {
    authority, context: { ...context, contractVersion: context.contractVersion + 1 },
  }).ok, false);
  assert.equal(verifyLocalWitness(receipt, {
    authority, context: { ...context, objectiveHash: 'c'.repeat(64) },
  }).ok, false);
  assert.equal(verifyLocalWitness(receipt, {
    authority, context: { ...context, attemptNo: context.attemptNo + 1 },
  }).ok, false);
  assert.equal(verifyLocalWitness(receipt, {
    authority, context: { ...context, providerRunId: 'other-run' },
  }).ok, false);
  assert.equal(verifyLocalWitness(receipt, {
    authority, context: { ...context, toolCallId: 'other-tool-call' },
  }).ok, false);
  assert.equal(verifyLocalWitness(receipt, {
    authority, context: { ...context, projectRoot: '/tmp/other-project' },
  }).ok, false);
  assert.equal(verifyLocalWitness(receipt, {
    authority, context: { ...context, path: 'src/other.js' },
  }).ok, false);
  assert.equal(verifyLocalWitness(receipt, { authority, context: {} }).ok, false);
  assert.deepEqual(verifyLocalWitness({ ...receipt, publicKey: authority.publicKey }, {
    authority, context,
  }), { ok: false, reason: 'unknown_field' });
  const oversizedSignature = verifyLocalWitness({
    ...receipt,
    signature: 'A'.repeat(1_000_000),
  }, { authority, context });
  assert.deepEqual(oversizedSignature, { ok: false, reason: 'invalid_signature' });

  const grant = authority.sign({
    version: 2,
    algorithm: 'Ed25519',
    operation: 'delete-created-file',
    kid: authority.kid,
    authorityEpoch: authority.authorityEpoch,
    capabilityId: 'capability-witness-replay',
    path: 'src/sum.js',
    canonicalPath: '/tmp/memda-witness-project/src/sum.js',
    projectRoot: '/tmp/memda-witness-project',
    sessionId: 'session',
    turnId: 'turn',
    identity: { dev: 1, ino: 2, size: 3, mtimeMs: 4, mode: 5 },
    issuedAtMs: 1,
    expiresAtMs: 2,
  });
  assert.equal(verifyLocalWitness(grant, { authority, context }).ok, false);
  assert.equal(verifyLocalWitness({ ...payload, signature: grant.signature }, {
    authority, context,
  }).reason, 'invalid_signature');
});

test('local goal witness rejects invalid transitions, unknown fields, unsafe paths, and oversized canonical payloads', () => {
  const { normalizeLocalWitnessPayload, signLocalWitness, verifyLocalWitness } = require('../lib/goal-local-witness');
  const authority = new ArtifactAuthority({ authorityEpoch: 'auth_validation_witness_test' });
  const base = witnessPayload(authority);
  const invalidPayloads = [
    { ...base, operation: 'modify', before: { exists: true, digest: BEFORE_DIGEST }, after: { exists: true, digest: BEFORE_DIGEST } },
    { ...base, operation: 'create', before: { exists: true, digest: BEFORE_DIGEST } },
    { ...base, operation: 'delete', before: { exists: false, digest: null }, after: { exists: false, digest: null } },
    { ...base, operation: 'read', before: { exists: false, digest: null }, after: { exists: false, digest: null } },
    { ...base, path: '../escape.js' },
    { ...base, path: './sum.js' },
    { ...base, path: '/absolute/sum.js' },
    { ...base, path: 'C:\\sum.js' },
    { ...base, path: 'src/\u0000sum.js' },
    { ...base, path: 'src/\uFFFDsum.js' },
    { ...base, projectRoot: 'C:\\tmp\\project' },
    { ...base, path: `src/${'x'.repeat(512)}.js` },
    { ...base, projectRoot: `/${'x'.repeat(2048)}` },
    { ...base, projectRoot: '/tmp/../escaped-root' },
    { ...base, schemaVersion: 2 },
    { ...base, purpose: 'artifact-capability.v2' },
    { ...base, operation: 'unknown' },
    { ...base, goalId: 'g'.repeat(161) },
    { ...base, providerRunId: 'r'.repeat(201) },
    { ...base, contractVersion: 0 },
    { ...base, attemptNo: Number.MAX_SAFE_INTEGER + 1 },
    { ...base, objectiveHash: 'not-a-sha256-digest' },
    { ...base, before: { exists: false, digest: BEFORE_DIGEST } },
    { ...base, extra: 'unknown' },
    { ...base, before: { exists: true, digest: BEFORE_DIGEST, extra: true } },
  ];
  for (const payload of invalidPayloads) {
    assert.throws(() => normalizeLocalWitnessPayload(payload));
    assert.throws(() => signLocalWitness(payload, { authority }));
  }

  const unicodeLargePayload = witnessPayload(authority, {
    kid: '界'.repeat(160),
    authorityEpoch: '界'.repeat(160),
    goalId: '界'.repeat(160),
    providerRunId: '界'.repeat(200),
    toolCallId: '界'.repeat(160),
    projectRoot: `/${'界'.repeat(2047)}`,
    path: '界'.repeat(512),
  });
  assert.throws(() => normalizeLocalWitnessPayload(unicodeLargePayload), (error) => error.code === 'witness_too_large');
  const invalidResult = verifyLocalWitness({ ...base, extra: 'unknown', signature: 'bad' }, {
    authority,
    context: witnessContext(base),
  });
  assert.equal(invalidResult.ok, false);
  assert.equal(typeof invalidResult.reason, 'string');
  assert.equal('error' in invalidResult, false);
  assert.equal('stack' in invalidResult, false);
});

test('runtime process acknowledges the parent generation before becoming ready', async (t) => {
  const authority = new ArtifactAuthority();
  // No startupTimeoutMs/idleTimeoutMs override: the pool's own defaults
  // (lib/runtime-process-pool.js:11 DEFAULT_STARTUP_TIMEOUT_MS = 30000, :43
  // idle 5 min) are longer than the 5s/1s this used to shrink them to, so the
  // production deadline stays the only hang guard.
  const pool = new RuntimeProcessPool({
    testOps: true,
    artifactAuthorityBootstrap: authority.workerBootstrap(),
  });
  t.after(() => pool.close());
  await pool.request('__testLargeResult', { bytes: 1 });
  const status = pool.getStatus();
  assert.equal(status.permissionAuthority.kid, authority.kid);
  assert.equal(status.permissionAuthority.authorityEpoch, authority.authorityEpoch);
  assert.equal(JSON.stringify(status).includes(authority.workerBootstrap().privateKeyPkcs8Der), false);
});

test('recycled runtime thread and process workers issue capabilities from the parent generation', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'artifact-authority-workers-'));
  const authority = new ArtifactAuthority();
  const bootstrap = authority.workerBootstrap();
  const workerPath = path.join(__dirname, '..', 'workers', 'runtime-worker.js');
  const issueFromThread = async (fileName) => {
    const pool = new WorkerThreadPool({
      name: 'artifact-authority-thread', workerPath, size: 1,
      workerData: { role: 'memda-runtime-worker', testOps: true, permissionAuthority: bootstrap },
      logger: { log() {}, warn() {}, error() {} },
    });
    try { return await pool.request('__testArtifactCapability', { root, fileName }); }
    finally { await pool.close(); }
  };
  const issueFromProcess = async (fileName) => {
    const pool = new RuntimeProcessPool({
      testOps: true, workerPath, artifactAuthorityBootstrap: bootstrap,
    });
    try { return await pool.request('__testArtifactCapability', { root, fileName }); }
    finally { await pool.close(); }
  };
  try {
    const results = [
      await issueFromThread('thread-1.txt'),
      await issueFromThread('thread-2.txt'),
      await issueFromProcess('process-1.txt'),
      await issueFromProcess('process-2.txt'),
    ];
    for (const result of results) {
      assert.equal(result.capability.kid, authority.kid);
      assert.equal(result.capability.authorityEpoch, authority.authorityEpoch);
      assert.equal(result.capability.version, 2);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

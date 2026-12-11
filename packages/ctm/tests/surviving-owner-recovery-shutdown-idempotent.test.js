'use strict';
// A failure after the 'retiring' intent is persisted must not wedge
// recovery. The persisted shutdownRequestId is re-sent until an ack is recorded;
// an acked operation never re-sends; replay never sends to an unverified duplicate.
// Fixtures mirror tests-integration/host-adoption-gate.test.js (stagedOperation,
// deterministicAdapters, confirmRecovery) so both drive the same operation model.

const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createSurvivingOwnerRecovery, operationPath } = require('../lib/surviving-owner-recovery');
const { draftDigest } = require('../lib/recovery-evidence');

function tmpDataDir() { return fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-shutdown-idempotent-test-')); }

function stagedOperation() {
  return {
    logicalSessionId: 'logical-1',
    nativeThreadId: 'thread-1',
    original: { hostId: 'original-host', pid: 101, birth: 'boot:101', recipeDigest: 'a'.repeat(64), uid: process.getuid(), executable: process.execPath, socketPath: '/tmp/original.sock', host: { pid: 301, birth: 'boot:301', uid: process.getuid(), executable: process.execPath } },
    duplicate: { hostId: 'duplicate-host', pid: 202, birth: 'boot:202', recipeDigest: 'a'.repeat(64), uid: process.getuid(), executable: process.execPath, socketPath: '/tmp/duplicate.sock', host: { pid: 302, birth: 'boot:302', uid: process.getuid(), executable: process.execPath } },
    draft: { revision: 'draft-1', digest: draftDigest({}, 'logical-1'), backupPath: '/tmp/private-draft.json' },
    writerWitness: { kind: 'operator-selected-original', provider: 'codex', nativeThreadId: 'thread-1', codexHome: '/tmp/codex-fixture', lockFile: { dev: '1', inode: '2' }, holder: { pid: 101, birth: 'boot:101', uid: process.getuid(), executable: process.execPath } },
    expectedOldController: { pid: 9, birth: 'boot:9', uid: process.getuid(), executable: process.execPath },
  };
}

async function confirmRecovery(recovery, operationId, dataDir) {
  const operation = await recovery.status(operationId);
  const preservationPath = path.join(dataDir, 'fresh-preservation');
  await fs.promises.writeFile(preservationPath, JSON.stringify({ draftFields: {} }), { mode: 0o600 });
  return recovery.confirm(operationId, {
    operationId, fenceNonce: operation.fenceNonce, controllerIdentity: operation.controllerIdentity,
    revision: operation.draft.revision, digest: operation.draft.digest, preservationPath,
    observedRoute: { logicalSessionId: operation.logicalSessionId, nativeThreadId: operation.nativeThreadId,
      pid: operation.duplicate.pid, birth: operation.duplicate.birth, hostId: operation.duplicate.hostId },
  });
}

// state.sends records the request id the adapter saw; state.fail ('unsent' |
// 'rejected' | undefined) makes the next send throw the production adapter's
// coded errors (lib/recovery-production-adapters.js shutdownDuplicate).
function deterministicAdapters(state) {
  return {
    controllerIdentity: { state: 'alive', pid: 10, birth: 'boot:10' },
    verifyEvidence: async () => { state.evidenceChecks = (state.evidenceChecks || 0) + 1; return true; },
    sampleProcess: async (pid) => pid === 9 || (pid === 202 && !state.alive) ? { state: 'dead', pid } : { state: 'alive', pid, birth: pid === 202 && state.reused ? 'reused' : `boot:${pid}` },
    probeHost: async (host) => ({ state: 'running', ...host, logicalSessionId: 'logical-1', nativeThreadId: 'thread-1', viewport: { contractVersion: 2, seedProvenance: 'live', liveBytesSinceSeed: 1, writesPending: false, readinessText: 'This conversation is open in another app\nClose it there and press R to continue here.' } }),
    shutdownDuplicate: async (target, operation) => {
      state.sends.push({ target, requestId: operation.shutdownRequestId, persisted: state.readPersisted?.() });
      const fail = state.fail; state.fail = undefined;
      if (fail === 'unsent') throw Object.assign(new Error('duplicate shutdown unsent: connect ECONNREFUSED'), { code: 'RECOVERY_SHUTDOWN_UNSENT' });
      if (fail === 'rejected') throw Object.assign(new Error('qualified duplicate retirement rejected'), { code: 'RECOVERY_SHUTDOWN_REJECTED', reason: 'native-conflict-changed' });
    },
    refreshHost: async () => {},
    verifyAdoption: async () => ({ adopted: state.adopted === true, pid: 101, birth: 'boot:101', hostId: 'original-host', recipeDigest: 'a'.repeat(64) }),
  };
}

async function confirmedRecovery(dataDir, state) {
  const recovery = createSurvivingOwnerRecovery({ dataDir, ...deterministicAdapters(state) });
  const staged = await recovery.stage(stagedOperation());
  assert.strictEqual((await recovery.bootstrap()).reason, 'awaiting-preservation');
  await confirmRecovery(recovery, staged.operationId, dataDir);
  const file = operationPath(dataDir, staged.operationId);
  state.readPersisted = () => JSON.parse(fs.readFileSync(file, 'utf8'));
  return { recovery, operationId: staged.operationId, file };
}

describe('surviving-owner recovery: idempotent duplicate shutdown', () => {
  it('an unsent shutdown is a retryable hold and re-sends the same persisted request id', async () => {
    const dataDir = tmpDataDir(), state = { alive: true, sends: [], fail: 'unsent' };
    try {
      const { recovery, file } = await confirmedRecovery(dataDir, state);
      const first = await recovery.bootstrap();
      assert.strictEqual(first.status, 'pending');
      assert.strictEqual(first.reason, 'duplicate-shutdown-unsent');
      assert.match(first.detail, /ECONNREFUSED/);
      const persisted = JSON.parse(fs.readFileSync(file, 'utf8'));
      assert.strictEqual(persisted.stage, 'retiring');
      assert.match(persisted.shutdownRequestId, /^[0-9a-f-]{36}$/);
      assert.strictEqual(persisted.shutdownAckedAt, null);
      assert.strictEqual(state.sends.length, 1);
      assert.strictEqual(state.sends[0].requestId, persisted.shutdownRequestId);
      // The intent and its id are durable before the first send.
      assert.strictEqual(state.sends[0].persisted.shutdownRequestId, persisted.shutdownRequestId);
      const checksBeforeResend = state.evidenceChecks;
      const second = await recovery.bootstrap();
      assert.strictEqual(second.reason, 'duplicate-exit-unverified');
      assert.strictEqual(state.sends.length, 2);
      assert.strictEqual(state.sends[1].requestId, persisted.shutdownRequestId);
      assert.strictEqual(state.sends[1].target.pid, 202);
      // Only the top-of-poll evidence check ran; nothing re-verifies between intent and re-send.
      assert.strictEqual(state.evidenceChecks - checksBeforeResend, 1);
      assert.ok(Number.isFinite(JSON.parse(fs.readFileSync(file, 'utf8')).shutdownAckedAt));
      state.alive = false;
      assert.strictEqual((await recovery.bootstrap()).status, 'ready-to-adopt');
      state.adopted = true;
      assert.strictEqual((await recovery.bootstrap()).status, 'completed');
      assert.strictEqual(state.sends.length, 2);
    } finally { await fs.promises.rm(dataDir, { recursive: true, force: true }); }
  });

  it('a host rejection is a named hold; once an ack is recorded a live duplicate is never re-sent', async () => {
    const dataDir = tmpDataDir(), state = { alive: true, sends: [], fail: 'rejected' };
    try {
      const { recovery, file } = await confirmedRecovery(dataDir, state);
      const first = await recovery.bootstrap();
      assert.strictEqual(first.status, 'pending');
      assert.strictEqual(first.reason, 'duplicate-shutdown-rejected');
      assert.strictEqual(first.detail, 'native-conflict-changed');
      assert.strictEqual(JSON.parse(fs.readFileSync(file, 'utf8')).shutdownAckedAt, null);
      assert.strictEqual((await recovery.bootstrap()).reason, 'duplicate-exit-unverified');
      assert.strictEqual(state.sends.length, 2);
      assert.strictEqual(state.sends[0].requestId, state.sends[1].requestId);
      assert.ok(Number.isFinite(JSON.parse(fs.readFileSync(file, 'utf8')).shutdownAckedAt));
      assert.strictEqual((await recovery.bootstrap()).reason, 'duplicate-exit-unverified');
      assert.strictEqual((await recovery.bootstrap()).reason, 'duplicate-exit-unverified');
      assert.strictEqual(state.sends.length, 2);
    } finally { await fs.promises.rm(dataDir, { recursive: true, force: true }); }
  });

  it('replay at retiring without an ack never sends to a duplicate whose birth changed', async () => {
    const dataDir = tmpDataDir(), state = { alive: true, sends: [], fail: 'unsent' };
    try {
      const { recovery } = await confirmedRecovery(dataDir, state);
      assert.strictEqual((await recovery.bootstrap()).reason, 'duplicate-shutdown-unsent');
      state.reused = true;
      const replay = await recovery.bootstrap();
      assert.strictEqual(replay.status, 'pending');
      assert.strictEqual(replay.reason, 'duplicate-unverified');
      assert.strictEqual(state.sends.length, 1);
    } finally { await fs.promises.rm(dataDir, { recursive: true, force: true }); }
  });

  it('a legacy retiring record without shutdownRequestId persists one before the re-send', async () => {
    const dataDir = tmpDataDir(), state = { alive: true, sends: [], fail: 'unsent' };
    try {
      const { recovery, file } = await confirmedRecovery(dataDir, state);
      assert.strictEqual((await recovery.bootstrap()).reason, 'duplicate-shutdown-unsent');
      // Rewrite the record as a legacy controller (one that never wrote shutdownRequestId) would have left it.
      const legacy = JSON.parse(fs.readFileSync(file, 'utf8'));
      delete legacy.shutdownRequestId; delete legacy.shutdownAckedAt;
      fs.writeFileSync(file, `${JSON.stringify(legacy, null, 2)}\n`, { mode: 0o600 });
      state.sends.length = 0;
      assert.strictEqual((await recovery.bootstrap()).reason, 'duplicate-exit-unverified');
      assert.strictEqual(state.sends.length, 1);
      assert.match(state.sends[0].requestId, /^[0-9a-f-]{36}$/);
      assert.strictEqual(state.sends[0].persisted.shutdownRequestId, state.sends[0].requestId);
      assert.ok(state.sends[0].persisted.revision > legacy.revision);
    } finally { await fs.promises.rm(dataDir, { recursive: true, force: true }); }
  });
});

'use strict';
// @test-inputs: ../../../lib/api/remote-sessions.js ../../../server.js ../../../lib/api/remote-sessions/
const S = require('../state');
const rootDelivery = require('../parts/01-root-delivery');
const test = require('node:test');
const assert = require('node:assert');
const Database = require('better-sqlite3');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');



test('reserved parent proof failures retain retryable reason and recover with the persisted nonces', async () => {
  async function exercise(mode) {
    const db = new Database(':memory:');
    try {
      S.remoteRelayStore.ensureRemoteRelaySchema(db);
      rootDelivery.migrateRemoteCommandTestDb(db);
      const namespace = { instanceId: 'reserved-proof-instance', namespaceHash: '5'.repeat(64) };
      const parentId = `reserved-parent-${mode}`;
      const childId = `reserved-child-${mode}`;
      const body = { session_id: 'reserved-session', pending_text: 'later proof', pending_message_id: childId };
      const childBody = { session_id: body.session_id, pending_text: body.pending_text };
      const parentEntry = {
        namespaceHash: namespace.namespaceHash, commandId: parentId, instanceId: namespace.instanceId,
        action: 'session.activate', sessionId: body.session_id,
        payloadHash: S.remoteCommandStore.remoteCommandPayloadHash(body), claimNonce: `parent-nonce-${mode}`,
      };
      const childEntry = {
        namespaceHash: namespace.namespaceHash, commandId: childId, instanceId: namespace.instanceId,
        action: 'session.activate.carried_input', sessionId: body.session_id,
        payloadHash: S.remoteCommandStore.remoteCommandPayloadHash(childBody), claimNonce: `child-nonce-${mode}`,
      };
      S.remoteCommandStore.reserveRemoteCommand(db, parentEntry, 1000);
      S.remoteCommandStore.reserveRemoteCommand(db, childEntry, 1000);
      if (mode === 'read-error') {
        S.remoteCommandStore.completeRemoteCommand(db, childEntry, {
          ok: true, type: 'session.activate.carried_input',
          result: { ok: true, queued: true, status: 'already_live', submission_id: childId },
        }, 1001);
      }
      let failReadOnce = mode === 'read-error';
      let proofReads = 0;
      let effects = 0;
      const makeRuntime = () => S.createRemoteCommandRuntime({
        getDb: () => db,
        remoteRelayStore: S.remoteRelayStore,
        runReadPoolOp: async (operation, payload) => {
          if (operation === 'getRemoteCommandReceipt') {
            proofReads += 1;
            if (failReadOnce) { failReadOnce = false; throw new Error('transient receipt worker failure'); }
            return S.remoteCommandStore.getRemoteCommandReceipt(db, payload);
          }
          return S.remoteCommandQueries.hasLegacyRemoteCommandPresence(db, { commandId: payload.commandId });
        },
        getDbPath: () => ':memory:',
        resolveAuthContext: async () => ({ authenticated: true }),
        readDeviceToken: async () => null,
        now: () => 1002,
      });
      const request = () => makeRuntime().execute({
        namespace,
        message: { id: parentId, type: 'session.activate', version: 1, body },
        authorize: async () => ({ ok: true }),
        handlers: { activateSession: async () => { effects += 1; return { ok: true }; } },
      });

      const first = await request();
      assert.equal(first.code, 'remote_command_unresolved');
      const uncertain = db.prepare('SELECT state, reason, claim_nonce FROM ctm_remote_command_receipts WHERE command_id = ?').get(parentId);
      assert.equal(uncertain.state, 'unknown');
      assert.notEqual(uncertain.reason, 'reconciliation_required', `${mode}: only ambiguous legacy data may poison future proof`);
      assert.equal(uncertain.claim_nonce, parentEntry.claimNonce);
      assert.equal(effects, 0, `${mode}: proof never dispatches the activation handler`);

      if (mode === 'child-pending') {
        S.remoteCommandStore.completeRemoteCommand(db, childEntry, {
          ok: true, type: 'session.activate.carried_input',
          result: { ok: true, queued: true, status: 'activating', submission_id: childId },
        }, 1003);
      }
      const recovered = await request();
      assert.equal(recovered.ok, true, `${mode}: a later strong child receipt proof recovers the parent`);
      assert.equal(recovered.duplicate, true);
      assert.equal(recovered.result.submission_id, childId);
      assert.equal(proofReads, mode === 'read-error' ? 2 : 2);
      assert.equal(effects, 0);
      const completedParent = db.prepare('SELECT state, claim_nonce FROM ctm_remote_command_receipts WHERE command_id = ?').get(parentId);
      assert.equal(completedParent.state, 'completed');
      assert.equal(completedParent.claim_nonce, parentEntry.claimNonce, 'completion uses the original persisted parent nonce');
    } finally {
      db.close();
    }
  }
  await exercise('child-pending');
  await exercise('read-error');
});

test('rejected child proof is reauthorized before marking unresolved or returning', async () => {
  const fixture = rootDelivery.coordinatorFixture({ initialState: 'unknown' });
  const entered = rootDelivery.deferred();
  const release = rootDelivery.deferred();
  let checks = 0;
  let effects = 0;
  const pending = fixture.coordinator.execute(rootDelivery.commandRequest({
    authorize: async () => {
      checks += 1;
      return checks === 4 ? { ok: false, code: 'owner_session_revoked', status: 401 } : { ok: true };
    },
    reconcile: async () => {
      entered.resolve();
      await release.promise;
      throw new Error('private proof read error');
    },
    dispatch: async () => { effects += 1; return { ok: true }; },
  }));
  await entered.promise;
  release.resolve();
  const denied = await pending;
  assert.equal(denied.code, 'owner_session_revoked');
  assert.equal(Object.hasOwn(denied, 'result'), false);
  assert.equal(fixture.calls.complete, 0);
  assert.equal(fixture.calls.dispatch, 0);
  assert.equal(effects, 0);
});

test('revocation while proof completion is held suppresses result disclosure after the CAS', async () => {
  const completeEntered = rootDelivery.deferred();
  const completeRelease = rootDelivery.deferred();
  const fixture = rootDelivery.coordinatorFixture({
    initialState: 'unknown',
    completeEntered,
    completeGate: completeRelease,
  });
  let checks = 0;
  let revoked = false;
  const request = () => fixture.coordinator.execute(rootDelivery.commandRequest({
    authorize: async () => {
      checks += 1;
      return revoked && checks === 5
        ? { ok: false, code: 'owner_session_revoked', status: 401 }
        : { ok: true };
    },
    reconcile: async () => ({ ok: true, status: 'proven' }),
    dispatch: async () => { fixture.calls.dispatch += 1; return { ok: true }; },
  }));
  const pending = request();
  await completeEntered.promise;
  revoked = true;
  completeRelease.resolve();
  const denied = await pending;
  assert.equal(denied.code, 'owner_session_revoked');
  assert.equal(Object.hasOwn(denied, 'result'), false);
  assert.equal(fixture.calls.complete, 1);
  assert.equal(fixture.receipts.values().next().value.state, 'completed', 'the matching immutable completion may win CAS');
  assert.equal(fixture.calls.dispatch, 0);

  revoked = false;
  checks = 0;
  const authorizedRetry = await request();
  assert.equal(authorizedRetry.duplicate, true);
  assert.equal(authorizedRetry.result.status, 'proven');
  assert.equal(fixture.calls.dispatch, 0);
});

test('concurrent equal proof retries share one proof read and one immutable completion', async () => {
  const proofEntered = rootDelivery.deferred();
  const proofRelease = rootDelivery.deferred();
  const fixture = rootDelivery.coordinatorFixture({ initialState: 'unknown' });
  let proofs = 0;
  const request = () => fixture.coordinator.execute(rootDelivery.commandRequest({
    reconcile: async () => {
      proofs += 1;
      proofEntered.resolve();
      await proofRelease.promise;
      return { ok: true, status: 'shared-proof' };
    },
    dispatch: async () => { fixture.calls.dispatch += 1; return { ok: true }; },
  }));
  const first = request();
  await proofEntered.promise;
  const second = request();
  proofRelease.resolve();
  const [a, b] = await Promise.all([first, second]);
  assert.equal(a.ok, true);
  assert.equal(b.ok, true);
  assert.equal(a.duplicate, true);
  assert.equal(b.duplicate, true);
  assert.equal(proofs, 1);
  assert.equal(fixture.calls.reserve, 1);
  assert.equal(fixture.calls.complete, 1);
  assert.equal(fixture.calls.dispatch, 0);
});

test('proof completion rejects cross-tuple and different-result CAS responses without disclosure', async () => {
  const transforms = [
    ['cross-tuple', (response) => ({
      ...response,
      receipt: { ...response.receipt, instanceId: 'different-instance' },
    })],
    ['different-result', (response) => {
      const conflicting = { ok: true, type: 'session.submit_input', result: { ok: true, private: 'other-winner' } };
      return { ...response, receipt: { ...response.receipt, result: conflicting }, result: conflicting };
    }],
  ];
  for (const [label, completeTransform] of transforms) {
    const fixture = rootDelivery.coordinatorFixture({ initialState: 'unknown', completeTransform });
    const result = await fixture.coordinator.execute(rootDelivery.commandRequest({
      reconcile: async () => ({ ok: true, private: 'claimed-proof' }),
    }));
    assert.equal(result.code, 'remote_command_unresolved', label);
    assert.equal(Object.hasOwn(result, 'result'), false, `${label}: claimed or conflicting result is not disclosed`);
    assert.equal(fixture.calls.complete, 1);
    assert.equal(fixture.calls.dispatch, 0);
  }
});

test('audit and reporter failures remain advisory after a runtime command completes', async () => {
  const db = new Database(':memory:');
  try {
    S.remoteRelayStore.ensureRemoteRelaySchema(db);
    rootDelivery.migrateRemoteCommandTestDb(db);
    let effects = 0;
    let reports = 0;
    const runtime = S.createRemoteCommandRuntime({
      getDb: () => db,
      remoteRelayStore: {
        ...S.remoteRelayStore,
        insertAudit() { throw new Error('private audit storage detail'); },
      },
      runReadPoolOp: async (operation, payload) => S.remoteCommandQueries.hasLegacyRemoteCommandPresence(db, { commandId: payload.commandId }),
      getDbPath: () => ':memory:',
      resolveAuthContext: async () => ({ authenticated: true }),
      readDeviceToken: async () => null,
      reportAuditFailure() {
        reports += 1;
        if (reports === 1) throw new Error('private synchronous reporter detail');
        return Promise.reject(new Error('private asynchronous reporter detail'));
      },
      now: () => 500,
    });
    const request = () => runtime.execute({
      namespace: { instanceId: 'boot-instance', namespaceHash: S.namespaceHash },
      message: { id: 'audit-advisory-command', type: 'instance.status', version: 1, body: {} },
      auth: { deviceId: 'fixture-device' },
      trustedTransport: { account_id: 'account', instance_id: 'status-instance', device_id: 'fixture-device' },
      authorize: async () => ({ ok: true }),
      handlers: { instanceStatus: () => { effects += 1; return { ok: true, answer: 'completed' }; } },
    });
    const first = await request();
    const replay = await request();
    assert.equal(first.ok, true);
    assert.equal(first.result.answer, 'completed');
    assert.equal(Object.hasOwn(first, 'duplicate'), false);
    assert.equal(replay.duplicate, true);
    assert.equal(effects, 1);
    assert.equal(reports, 2);
    assert.doesNotMatch(JSON.stringify(first), /private audit storage detail|private (?:synchronous|asynchronous) reporter detail/u);
    assert.equal(db.prepare('SELECT state FROM ctm_remote_command_receipts WHERE command_id = ?')
      .get('audit-advisory-command').state, 'completed');
  } finally {
    db.close();
  }
});

test('runtime reauthorizes after held audit persistence before disclosing a completed result', async () => {
  const db = new Database(':memory:');
  try {
    S.remoteRelayStore.ensureRemoteRelaySchema(db);
    rootDelivery.migrateRemoteCommandTestDb(db);
    const auditStarted = rootDelivery.deferred();
    const auditGate = rootDelivery.deferred();
    let auditCount = 0;
    let authorized = true;
    let effects = 0;
    const runtime = S.createRemoteCommandRuntime({
      getDb: () => db,
      remoteRelayStore: {
        ...S.remoteRelayStore,
        insertAudit: async () => {
          auditCount += 1;
          if (auditCount === 1) { auditStarted.resolve(); await auditGate.promise; }
        },
      },
      runReadPoolOp: async (_operation, payload) => S.remoteCommandQueries.hasLegacyRemoteCommandPresence(db, { commandId: payload.commandId }),
      getDbPath: () => ':memory:',
      resolveAuthContext: async () => ({ authenticated: true }),
      readDeviceToken: async () => null,
      now: () => 600,
    });
    const request = () => runtime.execute({
      namespace: { instanceId: 'boot-instance', namespaceHash: S.namespaceHash },
      message: { id: 'post-audit-auth-command', type: 'instance.status', version: 1, body: {} },
      auth: { deviceId: 'fixture-device' },
      trustedTransport: { account_id: 'account', instance_id: 'legacy-instance', device_id: 'fixture-device' },
      authorize: async () => authorized
        ? { ok: true }
        : { ok: false, code: 'owner_session_revoked', status: 401, private: 'must-not-escape' },
      handlers: { instanceStatus: () => { effects += 1; return { ok: true, privateFixture: 'receipt-data' }; } },
    });

    const pending = request();
    await auditStarted.promise;
    authorized = false;
    auditGate.resolve();
    const denied = await pending;
    assert.equal(denied.code, 'owner_session_revoked');
    assert.equal(denied.status, 401);
    assert.equal(Object.hasOwn(denied, 'result'), false);
    assert.doesNotMatch(JSON.stringify(denied), /receipt-data|must-not-escape/u);
    assert.equal(db.prepare('SELECT state FROM ctm_remote_command_receipts WHERE command_id = ?')
      .get('post-audit-auth-command').state, 'completed');

    authorized = true;
    const retry = await request();
    assert.equal(retry.duplicate, true);
    assert.equal(retry.result.privateFixture, 'receipt-data');
    assert.equal(effects, 1, 'freshly authorized retry discloses the immutable result without redispatch');
  } finally {
    db.close();
  }
});

test('status socket authentication rejects actual-instance changes after device and owner awaits', async () => {
  const originalGetter = S.instanceIdentityAccess.getCachedInstanceId;
  let currentInstance = 'actual-a';
  S.instanceIdentityAccess.getCachedInstanceId = () => currentInstance;
  try {
    async function gatedCheck(auth, validatorName, nextInstance) {
      const entered = rootDelivery.deferred();
      const release = rootDelivery.deferred();
      const runtime = S.createRemoteCommandRuntime({
        getDb: () => null,
        runReadPoolOp: async () => false,
        getDbPath: () => ':memory:',
        resolveAuthContext: async () => auth,
        readDeviceToken: async () => {
          entered.resolve();
          await release.promise;
          return { created_at: Date.now() - 1000, expires_at: Date.now() + 60_000, scopes: ['read'] };
        },
        validateOwnerAuth: async () => {
          entered.resolve();
          await release.promise;
          return auth;
        },
      });
      const namespace = S.deriveRemoteCommandNamespace(auth, 'actual-a');
      const pending = runtime.freshStatusSocketAuth({ auth }, {
        instanceId: 'actual-a', namespaceHash: namespace.namespaceHash, sessionId: 'session-a',
      });
      await entered.promise;
      currentInstance = nextInstance;
      release.resolve();
      assert.equal(await pending, null, `${validatorName}: cached actual identity changed while its auth check was pending`);
      currentInstance = 'actual-a';
    }

    const deviceAuth = {
      authenticated: true, isLoopback: false, source: 'device-token', deviceId: 'device-a', scopes: new Set(['read']),
    };
    const ownerAuth = {
      authenticated: true, isLoopback: false, source: 'microsoft-owner-session',
      principal: { kind: 'owner' }, ownerSessionId: 'owner-session-a', ownerGeneration: 3,
      instanceId: 'actual-a', scopes: new Set(['read']),
    };
    await gatedCheck(deviceAuth, 'device token lookup', 'actual-b');
    await gatedCheck(deviceAuth, 'device token invalidation', null);
    await gatedCheck(ownerAuth, 'owner validation', 'actual-b');
    await gatedCheck(ownerAuth, 'owner validation invalidation', null);
  } finally {
    S.instanceIdentityAccess.getCachedInstanceId = originalGetter;
  }
});

test('equal in-flight commands share one reservation and effect while pending conflicts do not reserve', async () => {
  const entered = rootDelivery.deferred();
  const gate = rootDelivery.deferred();
  const fixture = rootDelivery.coordinatorFixture({ reserveGate: gate, reserveEntered: entered });
  const first = fixture.coordinator.execute(rootDelivery.commandRequest({ dispatch: async () => {
    fixture.calls.dispatch += 1;
    return { ok: true };
  } }));
  await entered.promise;
  const equal = fixture.coordinator.execute(rootDelivery.commandRequest());
  const conflict = fixture.coordinator.execute(rootDelivery.commandRequest({
    message: { ...rootDelivery.commandRequest().message, body: { session_id: 'session-1', text: 'changed' } },
  }));
  assert.equal((await conflict).code, 'remote_command_conflict');
  gate.resolve();
  const [a, b] = await Promise.all([first, equal]);
  assert.equal(Object.hasOwn(a, 'duplicate'), false);
  assert.deepEqual(b, { ...a, duplicate: true });
  assert.equal(fixture.calls.reserve, 1);
  assert.equal(fixture.calls.dispatch, 1);
});

test('pinned frozen payload cannot be changed while reservation is waiting', async () => {
  const entered = rootDelivery.deferred();
  const gate = rootDelivery.deferred();
  const fixture = rootDelivery.coordinatorFixture({ reserveGate: gate, reserveEntered: entered });
  const request = rootDelivery.commandRequest({ dispatch: async (message) => {
    fixture.calls.dispatch += 1;
    assert.equal(Object.isFrozen(message.body), true);
    assert.equal(message.body.text, 'hello');
    return { ok: true, echo: message.body.text };
  } });
  const pending = fixture.coordinator.execute(request);
  await entered.promise;
  request.message.body.text = 'tampered';
  gate.resolve();
  const result = await pending;
  assert.equal(result.result.echo, 'hello');
  assert.equal(fixture.calls.dispatch, 1);
  const receipt = [...fixture.receipts.values()][0];
  assert.equal(receipt.payloadHash, S.remoteCommandStore.remoteCommandPayloadHash({ session_id: 'session-1', text: 'hello' }));
});

test('completed durable results require fresh authorization and are not redispatched', async () => {
  const fixture = rootDelivery.coordinatorFixture();
  const first = rootDelivery.commandRequest({ dispatch: async () => { fixture.calls.dispatch += 1; return { ok: true, private: 'saved' }; } });
  const delivered = await fixture.coordinator.execute(first);
  assert.equal(delivered.result.private, 'saved');
  assert.equal(Object.hasOwn(delivered, 'duplicate'), false, 'the first completed execution is not a duplicate');
  const replay = await fixture.coordinator.execute(first);
  assert.deepEqual(replay, { ...delivered, duplicate: true });
  const denied = await fixture.coordinator.execute(rootDelivery.commandRequest({ authorize: async () => ({ ok: false, code: 'forbidden', status: 403 }) }));
  assert.equal(denied.code, 'forbidden');
  assert.equal(fixture.calls.reserve, 2);
  assert.equal(fixture.calls.dispatch, 1);
});

test('reserved receipts and legacy presence remain unresolved without exposing prior values or dispatching', async () => {
  const reserved = rootDelivery.coordinatorFixture({ initialState: 'reserved' });
  const stuck = await reserved.coordinator.execute(rootDelivery.commandRequest());
  assert.equal(stuck.code, 'remote_command_unresolved');
  assert.equal(stuck.command_id, 'coordinator-command');
  assert.equal(reserved.calls.dispatch, 0);

  const unknown = rootDelivery.coordinatorFixture({ initialState: 'unknown' });
  assert.equal((await unknown.coordinator.execute(rootDelivery.commandRequest())).code, 'remote_command_unresolved');
  assert.equal(unknown.calls.dispatch, 0);

  const legacy = rootDelivery.coordinatorFixture({ legacy: true });
  const old = await legacy.coordinator.execute(rootDelivery.commandRequest());
  assert.equal(old.code, 'remote_command_unresolved');
  assert.equal(legacy.calls.dispatch, 0);
  assert.equal(legacy.calls.lastReason, 'reconciliation_required');
});

test('separate namespace receipts are independent and acquired reservations require exact proof', async () => {
  const fixture = rootDelivery.coordinatorFixture();
  const first = await fixture.coordinator.execute(rootDelivery.commandRequest({ dispatch: async () => {
    fixture.calls.dispatch += 1;
    return { ok: true };
  } }));
  const otherNamespace = await fixture.coordinator.execute(rootDelivery.commandRequest({
    namespace: { instanceId: 'instance-2', namespaceHash: 'c'.repeat(64) },
    dispatch: async () => { fixture.calls.dispatch += 1; return { ok: true }; },
  }));
  assert.equal(first.ok, true);
  assert.equal(otherNamespace.ok, true);
  assert.equal(fixture.calls.reserve, 2);
  assert.equal(fixture.calls.dispatch, 2);

  let dispatched = 0;
  let marked = 0;
  const malformed = S.createRemoteCommandCoordinator({
    reserve: async (entry) => ({ acquired: true, state: 'reserved', receipt: { ...entry, receiptId: 'wrong', state: 'reserved' } }),
    complete: async () => { throw new Error('must not complete'); },
    markUnknown: async () => { marked += 1; },
    lookupLegacyPresence: async () => false,
  });
  const rejected = await malformed.execute(rootDelivery.commandRequest({ dispatch: async () => { dispatched += 1; return { ok: true }; } }));
  assert.equal(rejected.code, 'remote_command_unresolved');
  assert.equal(dispatched, 0);
  assert.equal(marked, 1);
});

test('revoked equal-command joiners receive no private result after waiting', async () => {
  const entered = rootDelivery.deferred();
  const gate = rootDelivery.deferred();
  const fixture = rootDelivery.coordinatorFixture({ reserveGate: gate, reserveEntered: entered });
  const leader = fixture.coordinator.execute(rootDelivery.commandRequest({ dispatch: async () => ({ ok: true, private: 'only-authorized' }) }));
  await entered.promise;
  let joinChecks = 0;
  const joiner = fixture.coordinator.execute(rootDelivery.commandRequest({
    authorize: async () => {
      joinChecks += 1;
      return joinChecks === 1 ? { ok: true } : { ok: false, code: 'owner_session_revoked', status: 401 };
    },
  }));
  await Promise.resolve();
  await Promise.resolve();
  gate.resolve();
  const [leaderResult, joinResult] = await Promise.all([leader, joiner]);
  assert.equal(leaderResult.result.private, 'only-authorized');
  assert.equal(joinResult.code, 'owner_session_revoked');
  assert.equal(joinResult.status, 401);
  assert.equal(Object.hasOwn(joinResult, 'result'), false);
});

test('dispatch and completion failures mark unresolved without retry or raw-error leakage', async () => {
  const partial = rootDelivery.coordinatorFixture({ markFailure: true, reportFailure: true });
  const thrown = await partial.coordinator.execute(rootDelivery.commandRequest({ dispatch: async () => {
    partial.calls.dispatch += 1;
    throw new Error('private dispatch failure');
  } }));
  assert.equal(thrown.code, 'remote_command_unresolved');
  assert.equal(partial.calls.lastReason, 'dispatch_unresolved');
  assert.equal(partial.calls.dispatch, 1);
  assert.doesNotMatch(JSON.stringify(thrown), /private dispatch failure|private marker detail|private report detail/u);

  const completion = rootDelivery.coordinatorFixture({ completeFailure: true });
  const failed = await completion.coordinator.execute(rootDelivery.commandRequest({ dispatch: async () => {
    completion.calls.dispatch += 1;
    return { ok: true };
  } }));
  assert.equal(failed.code, 'remote_command_unresolved');
  assert.equal(completion.calls.lastReason, 'completion_unavailable');
  assert.equal(completion.calls.dispatch, 1);
});

test('identity projection rewrites explicit Root and web identifiers through dispatch and cached completion only', async () => {
  const fixture = rootDelivery.coordinatorFixture();
  const result = await fixture.coordinator.execute(rootDelivery.commandRequest({ dispatch: async (message) => ({
    ok: true,
    submission_id: message.id,
    input_id: `remote:${message.id}`,
    inputId: `web:${message.id}`,
    clientMessageId: message.id,
    client_message_id: message.id,
    message_id: 'same text in an unrelated field',
    text: message.id,
    errors: [message.id],
  }) }));
  assert.equal(result.result.submission_id, 'coordinator-command');
  assert.equal(result.result.input_id, 'remote:coordinator-command');
  assert.equal(result.result.inputId, 'web:coordinator-command');
  assert.equal(result.result.clientMessageId, 'coordinator-command');
  assert.equal(result.result.client_message_id, 'coordinator-command');
  assert.equal(result.result.message_id, 'same text in an unrelated field');
  assert.equal(result.result.text.startsWith('remote-v2:'), true);
  assert.equal(result.result.errors[0], result.result.text);

  const replay = await fixture.coordinator.execute(rootDelivery.commandRequest({ dispatch: async () => {
    assert.fail('cached completion must not dispatch');
  } }));
  assert.equal(replay.duplicate, true);
  assert.equal(replay.result.clientMessageId, 'coordinator-command');
  assert.equal(replay.result.client_message_id, 'coordinator-command');
  assert.equal(replay.result.input_id, 'remote:coordinator-command');
  assert.equal(replay.result.text, result.result.text, 'user text remains byte-equal through completion cache projection');

  const aliasFixture = rootDelivery.coordinatorFixture();
  const aliases = await aliasFixture.coordinator.execute(rootDelivery.commandRequest({ dispatch: async message => ({
    ok: true,
    input_id: `web:${message.id}`,
    inputId: `remote:${message.id}`,
  }) }));
  assert.equal(aliases.result.input_id, 'web:coordinator-command');
  assert.equal(aliases.result.inputId, 'remote:coordinator-command');
  const aliasesCached = await aliasFixture.coordinator.execute(rootDelivery.commandRequest({ dispatch: async () => assert.fail('cache hit must not dispatch') }));
  assert.equal(aliasesCached.result.input_id, 'web:coordinator-command');
  assert.equal(aliasesCached.result.inputId, 'remote:coordinator-command');
});

test('canonical 20 KB dense numeric payload and result are accepted by coordinator cloning', async () => {
  const fixture = rootDelivery.coordinatorFixture();
  const body = { items: Array(10_000).fill(0), tail: 'ok' };
  assert.equal(Buffer.byteLength(JSON.stringify(body), 'utf8'), 20_023);
  const result = await fixture.coordinator.execute(rootDelivery.commandRequest({
    message: { id: 'dense-command', type: 'session.submit_input', version: 1, body },
    dispatch: async (message) => ({ ok: true, values: Array(message.body.items.length).fill(0), tail: message.body.tail }),
  }));
  assert.equal(result.ok, true);
  assert.equal(result.result.values.length, 10_000);
  assert.equal(result.result.tail, 'ok');
});

test('durable tuple conflict is a 409 and does not inspect legacy data or mutate the receipt', async () => {
  const fixture = rootDelivery.coordinatorFixture();
  const original = rootDelivery.commandRequest({ dispatch: async () => ({ ok: true, private: 'original' }) });
  assert.equal((await fixture.coordinator.execute(original)).ok, true);
  const legacyBefore = fixture.calls.legacy;
  const changed = rootDelivery.commandRequest({
    message: { ...original.message, body: { session_id: 'session-1', text: 'different-payload' } },
    dispatch: async () => { fixture.calls.dispatch += 1; return { ok: true }; },
  });
  const result = await fixture.coordinator.execute(changed);
  assert.equal(result.code, 'remote_command_conflict');
  assert.equal(result.status, 409);
  assert.equal(fixture.calls.legacy, legacyBefore);
  assert.equal(fixture.calls.dispatch, 0);
  assert.equal(fixture.calls.markUnknown, 0);
});

test('safe denials preserve approved owner and device codes and statuses at each authorization checkpoint', async () => {
  const denials = [
    ['owner_scope_required', 403], ['owner_auth_required', 401],
    ['owner_session_invalid', 401], ['owner_session_revoked', 401],
    ['owner_session_expired', 401], ['owner_auth_unavailable', 503], ['remote_command_auth_unavailable', 503],
    ['device_token_lookup_failed', 503], ['device_not_found', 404],
    ['device_revoked', 401], ['token_expired', 401], ['token_revoked', 401],
    ['device_token_required', 403], ['device_mismatch', 403],
    // step_up_required is not a code the coordinator recognises (it normalises to `unauthorized`),
    // so it is not one of the "approved" denial codes.
  ];
  for (const [code, status] of denials) {
    const fixture = rootDelivery.coordinatorFixture();
    const result = await fixture.coordinator.execute(rootDelivery.commandRequest({ authorize: async () => ({ ok: false, code, status, message: 'private detail' }) }));
    assert.equal(result.code, code, code);
    assert.equal(result.status, status, code);
    assert.equal(fixture.calls.reserve, 0, code);
    assert.equal(fixture.calls.dispatch, 0, code);
  }

  const unknownDenial = rootDelivery.coordinatorFixture();
  const unknownResult = await unknownDenial.coordinator.execute(rootDelivery.commandRequest({
    authorize: async () => ({ ok: false, code: 'arbitrary_private_failure', status: 503 }),
  }));
  assert.equal(unknownResult.code, 'unauthorized');
  assert.equal(unknownResult.status, 503);

  const delivery = rootDelivery.coordinatorFixture();
  let deliveryChecks = 0;
  const delivered = await delivery.coordinator.execute(rootDelivery.commandRequest({
    dispatch: async () => ({ ok: true, private: 'must-not-leak' }),
    authorize: async () => {
      deliveryChecks += 1;
      return deliveryChecks === 3
        ? { ok: false, code: 'owner_auth_unavailable', status: 503 }
        : { ok: true };
    },
  }));
  assert.equal(delivered.code, 'owner_auth_unavailable');
  assert.equal(delivered.status, 503);
  assert.equal(Object.hasOwn(delivered, 'result'), false);

  const beforeEffect = rootDelivery.coordinatorFixture();
  let effectChecks = 0;
  const deniedEffect = await beforeEffect.coordinator.execute(rootDelivery.commandRequest({
    dispatch: async () => { beforeEffect.calls.dispatch += 1; return { ok: true }; },
    authorize: async () => {
      effectChecks += 1;
      return effectChecks === 2
        ? { ok: false, code: 'owner_scope_required', status: 403 }
        : { ok: true };
    },
  }));
  assert.equal(deniedEffect.code, 'owner_scope_required');
  assert.equal(deniedEffect.status, 403);
  assert.equal(beforeEffect.calls.dispatch, 0);
});

test('malformed durable completion proof cannot deliver a private callback result', async () => {
  let reservation;
  const coordinator = S.createRemoteCommandCoordinator({
    reserve: async (entry) => {
      const receiptId = S.remoteCommandStore.remoteCommandReceiptId(entry.namespaceHash, entry.commandId);
      reservation = { ...entry, receiptId, state: 'reserved' };
      return { acquired: true, state: 'reserved', receipt: reservation };
    },
    complete: async () => ({
      state: 'completed', acquired: false,
      receipt: { ...reservation, receiptId: 'wrong-receipt', state: 'completed', result: { ok: true, secret: 'private' } },
      result: { ok: true, secret: 'private' },
    }),
    markUnknown: async () => {},
    lookupLegacyPresence: async () => false,
  });
  const result = await coordinator.execute(rootDelivery.commandRequest({ dispatch: async () => ({ ok: true }) }));
  assert.equal(result.code, 'remote_command_unresolved');
  assert.equal(Object.hasOwn(result, 'result'), false);
  assert.doesNotMatch(JSON.stringify(result), /private/u);
});

test('reconciliation requires a fresh authorized actor and a clean legacy-presence result before proof', async () => {
  const cases = [
    { name: 'legacy presence', options: { legacy: true } },
    { name: 'nonboolean legacy presence', options: { legacy: 'false' } },
    { name: 'legacy read failure', options: { legacyFailure: true } },
    { name: 'reconciliation required reason', options: { initialReason: 'reconciliation_required' } },
    { name: 'authorization before legacy read', denyAt: 2 },
    { name: 'authorization after legacy read', denyAt: 3 },
    { name: 'authorization after child proof read', denyAt: 4 },
  ];
  for (const scenario of cases) {
    const fixture = rootDelivery.coordinatorFixture({ initialState: 'unknown', ...scenario.options });
    let checks = 0;
    let proofs = 0;
    let proofEntered;
    let proofRelease;
    if (scenario.name === 'authorization after child proof read') {
      proofEntered = rootDelivery.deferred();
      proofRelease = rootDelivery.deferred();
    }
    const request = fixture.coordinator.execute(rootDelivery.commandRequest({
      authorize: async () => {
        checks += 1;
        return checks === scenario.denyAt
          ? { ok: false, code: 'owner_session_revoked', status: 401 }
          : { ok: true };
      },
      reconcile: async ({ entry, message, body, receipt }) => {
        proofs += 1;
        assert.equal(Object.isFrozen(entry), true);
        assert.equal(Object.isFrozen(message), true);
        assert.equal(Object.isFrozen(body), true);
        assert.equal(Object.isFrozen(receipt), true);
        if (proofEntered) { proofEntered.resolve(); await proofRelease.promise; }
        return { ok: true, result: { private: 'proof-result' } };
      },
    }));
    if (proofEntered) {
      await proofEntered.promise;
      proofRelease.resolve();
    }
    const result = await request;
    assert.ok(result.code === 'remote_command_unresolved' || result.code === 'owner_session_revoked', scenario.name);
    assert.equal(Object.hasOwn(result, 'result'), false, `${scenario.name}: no unauthorized proof result`);
    assert.equal(proofs, scenario.name === 'authorization after child proof read' ? 1 : 0, scenario.name);
    assert.equal(fixture.calls.complete, 0, `${scenario.name}: parent completion is not attempted`);
    assert.equal(fixture.calls.dispatch, 0, `${scenario.name}: reconcile cannot dispatch work`);
  }
});

test('Root delivery selector validates parent and missing latest before selecting deterministic sequence one', () => {
  const snapshot = rootDelivery.rootDeliverySnapshot();
  const selected = S.selectRootDeliveryAttempt(snapshot);
  assert.deepEqual(selected, {
    ok: true, sequence: 1, commandId: `${snapshot.parent.receiptId}:delivery:0000000000000001`,
    body: { parent_receipt_id: snapshot.parent.receiptId, intent_hash: snapshot.parent.intentHash,
      text_hash: snapshot.parent.textHash, session_id: snapshot.parent.sessionId, delivery_sequence: 1 },
  });
  assert.equal(Object.isFrozen(selected), true);
  assert.equal(Object.isFrozen(selected.body), true);
  assert.equal(S.selectRootDeliveryAttempt(snapshot).commandId, selected.commandId);
  assert.equal(S.selectRootDeliveryAttempt(snapshot, { nextSequence: 99 }).sequence, 1,
    'caller-supplied next-sequence hints never authorize or alter a replay');
  const missingOwnLatest = { ...snapshot };
  delete missingOwnLatest.latest;
  for (const invalid of [null, {}, { ok: false, code: 'root_job_unavailable' }, { ok: true }, missingOwnLatest,
    rootDelivery.rootDeliverySnapshot({ parent: { textBytes: 0 } }), rootDelivery.rootDeliverySnapshot({ parent: { attempts: -1 } }),
    rootDelivery.rootDeliverySnapshot({ parent: { source: 'not-a-source' } }), rootDelivery.rootDeliverySnapshot({ parent: { commandId: 'remote-v2:bad' } })]) {
    assert.deepEqual(S.selectRootDeliveryAttempt(invalid), { ok: false, code: 'root_job_unavailable', retryable: false });
  }
  assert.deepEqual(S.selectRootDeliveryAttempt({ ...snapshot, latest: undefined }),
    { ok: false, code: 'remote_command_unresolved', retryable: false }, 'an owned but malformed latest is unresolved');
  for (const field of ['receiptId', 'namespaceHash', 'commandId', 'instanceId', 'sessionId', 'intentHash',
    'textHash', 'textBytes', 'source', 'createdAt', 'expiresAt', 'attempts']) {
    const malformed = { ...snapshot.parent, [field]: field === 'textBytes' || field === 'attempts' || field === 'createdAt' ? -1 : '' };
    assert.equal(S.selectRootDeliveryAttempt(rootDelivery.rootDeliverySnapshot({ parent: malformed })).code, 'root_job_unavailable', field);
  }
});

test('Root prompt admission stores a bounded parent descriptor and returns only query-backed opaque proof', async () => {
  const db = new Database(':memory:');
  try {
    S.remoteRelayStore.ensureRemoteRelaySchema(db);
    rootDelivery.migrateRemoteCommandTestDb(db);
    const instanceId = 'admission-instance';
    const namespace = { instanceId, namespaceHash: 'f'.repeat(64) };
    const session = { type: 'claude', agentSessionId: 'agent-admission' };
    const sequence = [];
    const rawCoordinator = S.createRemoteCommandCoordinator({
      reserve: (entry) => S.remoteCommandStore.reserveRemoteCommand(db, entry, 10),
      complete: (entry, result) => { sequence.push('complete'); return S.remoteCommandStore.completeRemoteCommand(db, entry, result, 11); },
      markUnknown: (entry, reason) => S.remoteCommandStore.markRemoteCommandUnknown(db, entry, reason, 12),
      lookupLegacyPresence: (commandId) => S.remoteCommandQueries.hasLegacyRemoteCommandPresence(db, { commandId }),
    });
    const coordinator = {
      execute: (request) => rawCoordinator.execute({
        ...request,
        dispatch: async (message, commandId) => {
          const value = await request.dispatch(message, commandId);
          sequence.push('dispatch-return');
          return value;
        },
      }),
    };
    const admission = S.createRootPromptAdmission({
      coordinator,
      freshRootPromptContext: async (_client, expectedNamespace) => {
        sequence.push('authorize');
        return { ok: true, namespace: expectedNamespace || namespace, actualInstanceId: instanceId };
      },
      getDb: () => db,
      getInstanceId: () => instanceId,
      captureTerminalTarget: (sessionId) => {
        sequence.push('target');
        assert.equal(sessionId, 'session-admission');
        return { session, isCurrent: () => true };
      },
      createSubmissionRecord: async (sessionId, text, options) => {
        sequence.push('record');
        assert.equal(options.messageType, S.ROOT_PROMPT_ACTION);
        return S.remoteRelayStore.upsertRemoteSubmission(db, {
          messageId: options.messageId, sessionId, messageType: options.messageType,
          text, source: options.source, status: 'received', createdAt: 20, expiresAt: 86_400_020,
        }, 20);
      },
      recordRuntimeAccepted: async (sessionId, originalSession, input) => {
        sequence.push('runtime');
        assert.equal(originalSession, session);
        assert.equal(sessionId, 'session-admission');
        assert.match(input.inputId, /^web:remote-v2:[a-f0-9]{64}$/u);
        return { accepted: true };
      },
      readAcceptedMetadata: (selector) => {
        sequence.push('proof');
        return S.rootJobQueries.getAcceptedRootJobMetadata(db, selector);
      },
      maxPromptBytes: 2 * 1024 * 1024,
    });
    const client = {};
    const result = await admission.submit(client, 'session-admission', 'prompt text', {
      clientMessageId: 'public-admission', source: 'http', attachments: [{ name: 'a' }],
    });
    assert.equal(result.response.ok, true);
    assert.equal(result.response.result.status, 'accepted');
    assert.equal(result.response.result.submission_id, 'public-admission');
    assert.equal(typeof result.admission, 'object');
    const committed = S.getCommittedRootAdmission(result.admission);
    assert.ok(committed);
    assert.equal(committed.metadata.commandId, 'public-admission');
    assert.equal(committed.metadata.sessionId, 'session-admission');
    assert.equal(committed.metadata.expiresAt, 86_400_020,
      'the genuine proof carries the exact expiry from the original confirmed row');
    assert.equal(S.getCommittedRootAdmission(JSON.parse(JSON.stringify(result.admission))), null);
    assert.equal(S.getCommittedRootAdmission({ ...result.admission }), null);
    for (const phase of ['record', 'runtime', 'complete', 'proof']) {
      assert.equal(sequence.filter((event) => event === phase).length, 1, `one ${phase}`);
    }
    assert.ok(sequence.indexOf('record') < sequence.indexOf('runtime'));
    assert.ok(sequence.indexOf('runtime') < sequence.indexOf('complete'));
    assert.ok(sequence.indexOf('complete') < sequence.indexOf('proof'));
    const parent = S.remoteCommandStore.getRemoteCommandReceipt(db, {
      namespaceHash: namespace.namespaceHash, commandId: 'public-admission',
    });
    assert.equal(parent.result.result.root_job.version, 1);
    assert.equal(parent.result.result.root_job.session_id, 'session-admission');
    assert.match(parent.result.result.root_job.intent_hash, /^[a-f0-9]{64}$/u);
    assert.equal(parent.result.result.root_job.text_hash.length, 64);
    assert.equal(parent.result.result.root_job.text_bytes, Buffer.byteLength('prompt text', 'utf8'));
    assert.equal(parent.result.result.root_job.source, 'http');
    assert.equal(parent.result.result.root_job.expires_at, 86_400_020,
      'the committed parent descriptor preserves that exact original expiry');
    assert.equal(committed.metadata.receiptId,
      S.remoteCommandStore.remoteCommandReceiptId(namespace.namespaceHash, 'public-admission'));
  } finally {
    db.close();
  }
});

test('Root coordinator facade captures one native operation lifetime and never exposes its coordinator', async (t) => {
  const originalGetInstance = S.instanceIdentityAccess.getCachedInstanceId;
  t.after(() => { S.instanceIdentityAccess.getCachedInstanceId = originalGetInstance; });
  const dbA = { prepare() { return {}; } };
  const dbB = { prepare() { return {}; } };
  let currentDb = dbA;
  let currentPath = '/fixture/root-a.db';
  let currentInstance = 'root-instance-a';
  S.instanceIdentityAccess.getCachedInstanceId = () => currentInstance;
  const runtime = S.createRemoteCommandRuntime({
    getDb: () => currentDb,
    getDbPath: () => currentPath,
    remoteRelayStore: S.remoteRelayStore,
    runReadPoolOp: async () => null,
    resolveAuthContext: async () => null,
    readDeviceToken: async () => null,
  });

  assert.equal(typeof runtime.captureRootPromptCoordinator, 'function',
    'the actual runtime must provide the internal operation-scoped Root facade');
  const scope = runtime.captureRootPromptCoordinator();
  assert.ok(Object.isFrozen(scope));
  assert.equal(scope.databaseHandle, dbA);
  assert.equal(scope.dbPath, '/fixture/root-a.db');
  assert.equal(scope.instanceId, 'root-instance-a');
  assert.equal(scope.isCurrent(), true);
  assert.equal(Object.hasOwn(scope, 'coordinator'), false, 'raw coordinator is never exposed');
  assert.equal(typeof scope.parent.execute, 'function');
  assert.equal(typeof scope.deliveryFor, 'function');

  currentDb = dbB;
  currentPath = '/fixture/root-b.db';
  currentInstance = 'root-instance-b';
  assert.equal(scope.isCurrent(), false, 'the captured operation lifetime is sticky after replacement');
  assert.equal(scope.databaseHandle, dbA);
  assert.equal(scope.dbPath, '/fixture/root-a.db');
  assert.equal(scope.instanceId, 'root-instance-a');
});

test('actual legacy autosend drain escalates canonical Root rows without a resident admission marker', async () => {
  const db = new Database(':memory:');
  try {
    S.remoteRelayStore.ensureRemoteRelaySchema(db);
    const sessionId = 'root-missing-marker-session';
    const privateId = `remote-v2:${'9'.repeat(64)}`;
    S.remoteRelayStore.upsertRemoteSubmission(db, {
      messageId: privateId, sessionId, messageType: 'web.submit_prompt',
      text: 'must remain readable but must never be replayed', status: 'blocked',
      result: { reason: 'session_input_in_flight', source: 'http' },
      createdAt: Date.now() - 1_000,
    }, Date.now());
    const sends = [];
    const statuses = [];
    const operationScope = {
      databaseHandle: db, dbPath: '/fixture/root-missing-marker.db', instanceId: 'root-missing-marker-instance',
      isCurrent: () => true, deliveryFor: () => null,
    };
    const rootPromptFlow = S.createRootPromptFlow({
      commandRuntime: { captureRootPromptCoordinator: () => operationScope },
      getDb: () => db, getInstanceId: () => operationScope.instanceId,
      runReadPoolOp: async (op, payload) => (op === 'listRemoteSubmissions' ? S.remoteRelayStore.listRemoteSubmissions(db, payload.options) : null), // Reconcile reads via the pool
      captureTerminalTarget: () => null,
      createSubmissionRecord: async () => null,
      runtimeInputBase: (_sessionId, _session, input) => input,
      recordRuntimeAccepted: async () => true,
      preflight: () => null, buildWritePayload: (_session, text) => text,
      deliverTerminal: async () => ({ ok: true }),
      storeStatus: async (...args) => statuses.push(args),
      markUnresolved: async (_database, row, details) => {
        statuses.push([row.session_id, row.message_id, 'needs_attention', details]);
      },
      sendWsJson() {}, maxPromptBytes: 1024 * 1024,
    });
    const serverSource = require('../../helpers/source-slice').readLogicalSource('packages/ctm/server.js')
    + '\n' + require('../../helpers/source-slice').readLogicalSource(require('node:path').resolve(path.join(S.__dirname, '..', 'lib', 'api', 'remote-sessions.js'))); // shard S1
    const drainSource = S.extractFunctionSource(serverSource, '_autoDriveBlockedSubmissions', { kind: 'function' }).text;
    const session = { type: 'claude', ptyProcess: { write() {} } };
    const context = {
      Array, Date, Number, Promise, String, setImmediate,
      CTM_QUEUE_AUTOSEND_ENABLED: true,
      CTM_QUEUE_AUTOSEND_ALLOWED_REASONS: new Set(['session_input_in_flight']),
      CTM_QUEUE_AUTOSEND_MAX_ATTEMPTS: 5,
      CTM_QUEUE_AUTOSEND_MAX_AGE_MS: 30 * 60 * 1000,
      CTM_QUEUE_AUTOSEND_USER_YIELD_MS: 3_000,
      sessions: new Map([[sessionId, session]]),
      approvalAgent: { lastUserActiveAt: () => 0 },
      dbModule: { getDb: () => db }, remoteRelayStore: S.remoteRelayStore,
      _isLiveTerminalSession: () => true,
      _storeRemoteSubmissionStatus: async (...args) => statuses.push(args),
      _retryBlockedSubmissionDelivery: async (_id, deliver) => { await deliver(); return { ok: true }; },
      _sendRemoteTerminalSubmission: (...args) => { sends.push(args); return Promise.resolve({ ok: true }); },
      rootPromptFlow,
      recordSessionDiagnostic() {},
    };
    context.remoteSessionsApi = { _sendRemoteTerminalSubmission: (...args) => context._sendRemoteTerminalSubmission(...args) }; // shard S1
    context._deps = context; // shard S1: moved bodies read their server.js deps as `_deps.<name>`
    vm.createContext(context);
    vm.runInContext(`${drainSource}\nthis.runDrain = _autoDriveBlockedSubmissions;`, context);
    await context.runDrain(sessionId, 'missing-marker-regression');

    assert.deepEqual(sends, [], 'legacy autosend must never type a canonical Root row without genuine in-memory admission');
    assert.ok(statuses.some(([, messageId, status]) => messageId === privateId && status === 'needs_attention'),
      'an unowned durable Root row is visibly escalated instead of replayed');
    assert.equal(session._autoDriveInFlight, false, 'the actual single-flight fence is released');
  } finally { db.close(); }
});
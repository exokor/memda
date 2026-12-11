'use strict';
const S = require('../state');
const rootDelivery = require('../parts/01-root-delivery');
const test = require('node:test');
const assert = require('node:assert');
const Database = require('better-sqlite3');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');



test('runtime refuses a held completion when the replacement SQLite handle has no receipt', async () => {
  const originalDb = new Database(':memory:');
  const replacementDb = new Database(':memory:');
  try {
    for (const db of [originalDb, replacementDb]) {
      S.remoteRelayStore.ensureRemoteRelaySchema(db);
      rootDelivery.migrateRemoteCommandTestDb(db);
    }
    let currentDb = originalDb;
    const entered = rootDelivery.deferred();
    const release = rootDelivery.deferred();
    const runtime = S.createRemoteCommandRuntime({
      getDb: () => currentDb,
      remoteRelayStore: S.remoteRelayStore,
      runReadPoolOp: async (_operation, payload) => S.remoteCommandQueries.hasLegacyRemoteCommandPresence(originalDb, { commandId: payload.commandId }),
      getDbPath: () => ':memory:',
      resolveAuthContext: async () => ({ authenticated: true }),
      readDeviceToken: async () => null,
      now: () => 515,
    });
    const commandId = 'runtime-db-lifetime-missing-receipt';
    const pending = runtime.execute({
      namespace: { instanceId: 'boot-instance', namespaceHash: S.namespaceHash },
      message: { id: commandId, type: 'instance.status', version: 1, body: {} },
      authorize: async () => ({ ok: true }),
      handlers: { instanceStatus: async () => { entered.resolve(); await release.promise; return { ok: true }; } },
    });
    await entered.promise;
    currentDb = replacementDb;
    release.resolve();
    const result = await pending;
    assert.equal(result.code, 'remote_command_auth_unavailable');
    assert.equal(originalDb.prepare('SELECT state FROM ctm_remote_command_receipts WHERE command_id = ?')
      .get(commandId).state, 'reserved');
    assert.equal(replacementDb.prepare('SELECT COUNT(*) AS n FROM ctm_remote_command_receipts WHERE command_id = ?')
      .get(commandId).n, 0, 'the coordinator never reserves or completes an absent replacement receipt');
  } finally {
    originalDb.close();
    replacementDb.close();
  }
});

test('runtime database lifetime guards held authorization, legacy reads, and advisory audit writes', async () => {
  for (const boundary of ['authorization', 'legacy-read', 'audit']) {
    const originalDb = new Database(':memory:');
    const replacementDb = new Database(':memory:');
    try {
      for (const db of [originalDb, replacementDb]) {
        S.remoteRelayStore.ensureRemoteRelaySchema(db);
        rootDelivery.migrateRemoteCommandTestDb(db);
      }
      let currentDb = originalDb;
      const entered = rootDelivery.deferred();
      const release = rootDelivery.deferred();
      const calls = { reserve: 0, complete: 0, markUnknown: 0, audit: 0, dispatch: 0 };
      const countedStore = {
        ...S.remoteRelayStore,
        reserveRemoteCommand(db, entry, at) {
          calls.reserve += 1;
          return S.remoteRelayStore.reserveRemoteCommand(db, entry, at);
        },
        completeRemoteCommand(db, entry, result, at) {
          calls.complete += 1;
          return S.remoteRelayStore.completeRemoteCommand(db, entry, result, at);
        },
        markRemoteCommandUnknown(db, entry, reason, at) {
          calls.markUnknown += 1;
          return S.remoteRelayStore.markRemoteCommandUnknown(db, entry, reason, at);
        },
        async insertAudit(db, entry) {
          calls.audit += 1;
          if (boundary === 'audit') { entered.resolve(); await release.promise; }
          return S.remoteRelayStore.insertAudit(db, entry);
        },
      };
      const runtime = S.createRemoteCommandRuntime({
        getDb: () => currentDb,
        remoteRelayStore: countedStore,
        runReadPoolOp: async (operation, payload) => {
          assert.equal(operation, 'hasLegacyRemoteCommandPresence');
          if (boundary === 'legacy-read') { entered.resolve(); await release.promise; }
          return S.remoteCommandQueries.hasLegacyRemoteCommandPresence(originalDb, { commandId: payload.commandId });
        },
        getDbPath: () => ':memory:',
        resolveAuthContext: async () => ({ authenticated: true }),
        readDeviceToken: async () => null,
        now: () => 520,
      });
      const commandId = `runtime-db-lifetime-${boundary}`;
      const pending = runtime.execute({
        namespace: { instanceId: 'boot-instance', namespaceHash: S.namespaceHash },
        message: { id: commandId, type: 'instance.status', version: 1, body: {} },
        authorize: async () => {
          if (boundary === 'authorization') { entered.resolve(); await release.promise; }
          return { ok: true };
        },
        handlers: { instanceStatus: async () => {
          calls.dispatch += 1;
          return { ok: true, answer: 'controlled-unit-seam' };
        } },
      });

      await entered.promise;
      currentDb = replacementDb;
      release.resolve();
      const result = await pending;

      assert.equal(result.code, 'remote_command_auth_unavailable', `${boundary}: stale work returns a bounded denial`);
      assert.equal(Object.hasOwn(result, 'result'), false, `${boundary}: stale work does not disclose the completed reply`);
      assert.equal(replacementDb.prepare('SELECT COUNT(*) AS n FROM ctm_remote_command_receipts WHERE command_id = ?')
        .get(commandId).n, 0, `${boundary}: replacement DB has no receipt mutation`);
      if (boundary === 'authorization') {
        assert.deepEqual(calls, { reserve: 0, complete: 0, markUnknown: 0, audit: 0, dispatch: 0 });
      } else if (boundary === 'legacy-read') {
        assert.equal(originalDb.prepare('SELECT state FROM ctm_remote_command_receipts WHERE command_id = ?')
          .get(commandId).state, 'reserved');
        assert.deepEqual(calls, { reserve: 1, complete: 0, markUnknown: 0, audit: 0, dispatch: 0 });
      } else {
        assert.equal(originalDb.prepare('SELECT state FROM ctm_remote_command_receipts WHERE command_id = ?')
          .get(commandId).state, 'completed');
        assert.deepEqual(calls, { reserve: 1, complete: 1, markUnknown: 0, audit: 1, dispatch: 1 });
      }
    } finally {
      originalDb.close();
      replacementDb.close();
    }
  }
});

test('runtime keeps a database switch sticky when a controlled getter observes A-to-B-to-A', async () => {
  const originalDb = new Database(':memory:');
  const replacementDb = new Database(':memory:');
  try {
    for (const db of [originalDb, replacementDb]) {
      S.remoteRelayStore.ensureRemoteRelaySchema(db);
      rootDelivery.migrateRemoteCommandTestDb(db);
    }
    let currentDb = originalDb;
    let returnToOriginalAfterRead = false;
    const observations = [];
    const getDb = () => {
      const observed = currentDb;
      observations.push(observed);
      if (returnToOriginalAfterRead && observed === replacementDb) {
        returnToOriginalAfterRead = false;
        currentDb = originalDb;
      }
      return observed;
    };
    const runtime = S.createRemoteCommandRuntime({
      getDb,
      remoteRelayStore: S.remoteRelayStore,
      runReadPoolOp: async (operation, payload) => {
        assert.equal(operation, 'hasLegacyRemoteCommandPresence');
        currentDb = replacementDb;
        returnToOriginalAfterRead = true;
        return S.remoteCommandQueries.hasLegacyRemoteCommandPresence(originalDb, { commandId: payload.commandId });
      },
      getDbPath: () => ':memory:',
      resolveAuthContext: async () => ({ authenticated: true }),
      readDeviceToken: async () => null,
      now: () => 530,
    });
    const commandId = 'runtime-db-lifetime-a-b-a';
    const resultPending = runtime.execute({
      namespace: { instanceId: 'boot-instance', namespaceHash: S.namespaceHash },
      message: { id: commandId, type: 'instance.status', version: 1, body: {} },
      authorize: async () => ({ ok: true }),
      handlers: { instanceStatus: () => ({ ok: true, answer: 'must-not-escape' }) },
    });
    // The getter reports B exactly once at the post-read lifetime boundary,
    // then returns A again. The unit seam controls this transition only.
    const initial = await resultPending;
    assert.equal(initial.code, 'remote_command_auth_unavailable');
    assert.ok(observations.includes(replacementDb), 'the lifetime boundary observes B before the getter returns A');
    assert.equal(originalDb.prepare('SELECT state FROM ctm_remote_command_receipts WHERE command_id = ?')
      .get(commandId).state, 'reserved', 'stale work does not dispatch or finalize the original reservation');
    assert.equal(currentDb, originalDb);
  } finally {
    originalDb.close();
    replacementDb.close();
  }
});

test('runtime retires a carried child and parent together when their original database is replaced', async () => {
  const originalDb = new Database(':memory:');
  const replacementDb = new Database(':memory:');
  try {
    for (const db of [originalDb, replacementDb]) {
      S.remoteRelayStore.ensureRemoteRelaySchema(db);
      rootDelivery.migrateRemoteCommandTestDb(db);
    }
    let currentDb = originalDb;
    const entered = rootDelivery.deferred();
    const release = rootDelivery.deferred();
    const runtime = S.createRemoteCommandRuntime({
      getDb: () => currentDb,
      remoteRelayStore: S.remoteRelayStore,
      runReadPoolOp: async (operation, payload) => {
        assert.equal(operation, 'hasLegacyRemoteCommandPresence');
        return S.remoteCommandQueries.hasLegacyRemoteCommandPresence(originalDb, { commandId: payload.commandId });
      },
      getDbPath: () => ':memory:',
      resolveAuthContext: async () => ({ authenticated: true }),
      readDeviceToken: async () => null,
      now: () => 535,
    });
    const namespace = { instanceId: 'boot-instance', namespaceHash: S.namespaceHash };
    const parentId = 'runtime-db-lifetime-carried-parent';
    const childId = 'runtime-db-lifetime-carried-child';
    const pending = runtime.execute({
      namespace,
      message: { id: parentId, type: 'session.activate', version: 1, body: {
        session_id: 'carried-session', pending_text: 'controlled carried input', pending_message_id: childId,
      } },
      authorize: async () => ({ ok: true }), // Controlled unit seam; this is not real authentication.
      handlers: { activateSession: async () => {
        entered.resolve();
        await release.promise;
        return { ok: true, queued: true, status: 'activating', submission_id: childId };
      } },
    });
    await entered.promise;
    const reserved = originalDb.prepare(`SELECT * FROM ctm_remote_command_receipts
      WHERE command_id IN (?, ?) ORDER BY command_id`).all(parentId, childId);
    assert.equal(reserved.length, 2, 'both parent and carried child are reserved before the effect');
    for (const row of reserved) {
      replacementDb.prepare(`INSERT INTO ctm_remote_command_receipts
        (receipt_id, namespace_hash, command_id, instance_id, action, session_id, payload_hash,
         claim_nonce, state, result_json, reason, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        row.receipt_id, row.namespace_hash, row.command_id, row.instance_id, row.action,
        row.session_id, row.payload_hash, row.claim_nonce, row.state, row.result_json,
        row.reason, row.created_at, row.updated_at);
    }
    currentDb = replacementDb;
    release.resolve();
    const result = await pending;
    assert.equal(result.code, 'remote_command_auth_unavailable');
    assert.equal(Object.hasOwn(result, 'result'), false);
    for (const db of [originalDb, replacementDb]) {
      const states = db.prepare(`SELECT command_id, state FROM ctm_remote_command_receipts
        WHERE command_id IN (?, ?) ORDER BY command_id`).all(parentId, childId);
      assert.deepEqual(states.map((row) => row.state), ['reserved', 'reserved']);
    }
  } finally {
    originalDb.close();
    replacementDb.close();
  }
});

test('runtime reserves carried activation as a private child and reuses the public child identity across parents', async () => {
  const db = new Database(':memory:');
  try {
    S.remoteRelayStore.ensureRemoteRelaySchema(db);
    rootDelivery.migrateRemoteCommandTestDb(db);
    const namespace = { instanceId: 'boot-instance', namespaceHash: 'a'.repeat(64) };
    const childPublicId = 'carried-child-public';
    const body = {
      session_id: 'session-carried', pending_text: 'the complete carried prompt',
      pending_message_id: childPublicId, pendingMessageId: childPublicId,
      model: 'gpt-6', attachment_ids: ['file-a'], unknown: { keep: true },
    };
    let effects = 0;
    let authChecks = 0;
    const seen = [];
    const runtime = S.createRemoteCommandRuntime({
      getDb: () => db,
      remoteRelayStore: S.remoteRelayStore,
      runReadPoolOp: async (operation, payload) => {
        assert.equal(operation, 'hasLegacyRemoteCommandPresence');
        return S.remoteCommandQueries.hasLegacyRemoteCommandPresence(db, { commandId: payload.commandId });
      },
      getDbPath: () => ':memory:',
      resolveAuthContext: async () => ({ authenticated: true }),
      readDeviceToken: async () => null,
      now: () => 700,
    });
    const execute = (parentId) => runtime.execute({
      namespace,
      message: { id: parentId, type: 'session.activate', version: 1, body },
      auth: { deviceId: 'device-carried' },
      trustedTransport: { account_id: 'trusted-account', instance_id: 'boot-instance', device_id: 'device-carried' },
      authorize: async () => { authChecks += 1; return { ok: true }; },
      handlers: {
        activateSession: async (sessionId, pinnedBody, message) => {
          if (!pinnedBody.pending_text) return { ok: true, status: 'already_live' };
          effects += 1;
          assert.equal(db.prepare(`
            SELECT COUNT(*) AS n FROM ctm_remote_command_receipts WHERE state = 'reserved'
              AND action IN ('session.activate', 'session.activate.carried_input')
          `).get().n, 2, 'parent and child receipts are both reserved before the activation effect');
          seen.push({ sessionId, body: pinnedBody, message });
          const privateChildId = pinnedBody.pending_message_id;
          S.remoteRelayStore.upsertRemoteSubmission(db, {
            messageId: privateChildId, sessionId, messageType: 'session.send_message',
            text: pinnedBody.pending_text, status: 'queued', result: { reason: 'queued_for_activation' },
          }, 700);
          return {
            ok: true, status: 'activating', queued: true, submission_id: privateChildId,
            echo: { text: pinnedBody.pending_text, attachment_ids: pinnedBody.attachment_ids },
          };
        },
      },
    });

    const first = await execute('parent-carried-one');
    const second = await execute('parent-carried-two');
    const replay = await execute('parent-carried-one');

    assert.equal(first.result.submission_id, childPublicId);
    assert.equal(second.result.submission_id, childPublicId);
    assert.equal(replay.result.submission_id, childPublicId);
    assert.deepEqual(first.result.echo, { text: body.pending_text, attachment_ids: body.attachment_ids });
    assert.equal(effects, 1, 'same child identity and body cause one real handler effect');
    assert.equal(seen.length, 1);
    assert.equal(seen[0].sessionId, 'session-carried');
    assert.equal(seen[0].message.type, 'session.activate');
    assert.ok(seen[0].body.pending_message_id.startsWith('remote-v2:'));
    assert.notEqual(seen[0].body.pending_message_id, childPublicId);
    assert.equal(Object.hasOwn(seen[0].body, 'pendingMessageId'), false);
    assert.equal(seen[0].body.pending_text, body.pending_text);
    assert.deepEqual(seen[0].body.attachment_ids, body.attachment_ids);
    assert.deepEqual(seen[0].body.unknown, body.unknown);

    const receipts = db.prepare(`
      SELECT command_id, action, session_id, state, payload_hash
      FROM ctm_remote_command_receipts ORDER BY command_id
    `).all();
    const childRows = receipts.filter((row) => row.command_id === childPublicId);
    assert.equal(childRows.length, 1);
    assert.equal(childRows[0].action, 'session.activate.carried_input');
    assert.equal(childRows[0].session_id, 'session-carried');
    assert.equal(childRows[0].state, 'completed');
    const childPayload = { ...body };
    delete childPayload.pending_message_id;
    delete childPayload.pendingMessageId;
    assert.equal(childRows[0].payload_hash, S.remoteCommandStore.remoteCommandPayloadHash(childPayload));
    const childReceiptId = db.prepare(`SELECT receipt_id FROM ctm_remote_command_receipts WHERE command_id = ?`)
      .get(childPublicId).receipt_id;
    const submission = db.prepare(`SELECT message_id, message_type, session_id FROM ctm_remote_submissions WHERE message_id = ?`)
      .get(childReceiptId);
    assert.deepEqual(submission, {
      message_id: childReceiptId, message_type: 'session.send_message', session_id: 'session-carried',
    });
    const listed = S.remoteCommandQueries.listScopedRemoteSubmissions(db, {
      namespaceHash: namespace.namespaceHash, instanceId: namespace.instanceId, sessionId: 'session-carried',
    });
    assert.equal(listed.length, 1);
    assert.equal(listed[0].message_id, childReceiptId);
    assert.equal(listed[0]._remoteCommand.commandId, childPublicId);
    assert.ok(authChecks >= 10, 'both parent and child coordinator callbacks reauthorize before/after callbacks');
    const empty = await runtime.execute({
      namespace,
      message: { id: 'empty-activation-parent', type: 'session.activate', version: 1, body: { session_id: 'session-carried' } },
      authorize: async () => ({ ok: true }),
      handlers: { activateSession: async () => ({ ok: true, status: 'already_live' }) },
    });
    assert.equal(empty.result.status, 'already_live');
    assert.equal(Object.hasOwn(empty.result, 'submission_id'), false);
    assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM ctm_remote_command_receipts
      WHERE action = 'session.activate.carried_input' AND session_id = 'session-carried'`).get().n, 1,
    'activation without text does not create a child reservation');
  } finally {
    db.close();
  }
});

test('simultaneous different-parent carried activation joins one in-flight child effect', async () => {
  const db = new Database(':memory:');
  try {
    S.remoteRelayStore.ensureRemoteRelaySchema(db);
    rootDelivery.migrateRemoteCommandTestDb(db);
    const entered = rootDelivery.deferred();
    const release = rootDelivery.deferred();
    const secondChildAuthorizationReached = rootDelivery.deferred();
    let effects = 0;
    let secondAuthorizations = 0;
    let childReserveCalls = 0;
    const countedStore = {
      ...S.remoteRelayStore,
      reserveRemoteCommand(connection, entry, nowMs) {
        if (entry.action === 'session.activate.carried_input') childReserveCalls += 1;
        return S.remoteRelayStore.reserveRemoteCommand(connection, entry, nowMs);
      },
    };
    const runtime = S.createRemoteCommandRuntime({
      getDb: () => db, remoteRelayStore: countedStore,
      runReadPoolOp: async (operation, payload) => {
        assert.equal(operation, 'hasLegacyRemoteCommandPresence');
        return S.remoteCommandQueries.hasLegacyRemoteCommandPresence(db, { commandId: payload.commandId });
      },
      getDbPath: () => ':memory:',
      resolveAuthContext: async () => ({ authenticated: true }),
      readDeviceToken: async () => null,
      now: () => 710,
    });
    const childId = 'simultaneous-carried-child';
    const body = { session_id: 'simultaneous-session', pending_text: 'same complete simultaneous body', pending_message_id: childId };
    function execute(parentId, isSecond = false) {
      return runtime.execute({
        namespace: { instanceId: 'simultaneous-instance', namespaceHash: 'b'.repeat(64) },
        message: { id: parentId, type: 'session.activate', version: 1, body },
        auth: { deviceId: 'simultaneous-device' },
        trustedTransport: { account_id: 'trusted-account', instance_id: 'simultaneous-instance', device_id: 'simultaneous-device' },
        authorize: async () => {
          if (isSecond && ++secondAuthorizations === 3) secondChildAuthorizationReached.resolve();
          return { ok: true };
        },
        handlers: { activateSession: async (sessionId, pinnedBody) => {
          if (!pinnedBody.pending_text) return { ok: true, status: 'already_live' };
          effects += 1;
          entered.resolve();
          await release.promise;
          S.remoteRelayStore.upsertRemoteSubmission(db, {
            messageId: pinnedBody.pending_message_id, sessionId,
            messageType: 'session.send_message', text: pinnedBody.pending_text,
            status: 'queued', result: { reason: 'queued_for_activation' },
          }, 710);
          return { ok: true, status: 'activating', queued: true, submission_id: pinnedBody.pending_message_id };
        } },
      });
    }
    const firstPending = execute('simultaneous-parent-one');
    await entered.promise;
    const secondPending = execute('simultaneous-parent-two', true);
    await secondChildAuthorizationReached.promise;
    assert.ok(secondAuthorizations >= 3,
      'the second parent initial, parent predispatch, and carried-child initial authorization signals were observed');
    release.resolve();
    const [first, second] = await Promise.all([firstPending, secondPending]);
    assert.equal(first.result.submission_id, childId);
    assert.equal(second.result.submission_id, childId);
    assert.equal(effects, 1);
    assert.equal(childReserveCalls, 1,
      'the concurrent second parent joined the in-flight child without a second durable child reservation');
    const rows = db.prepare('SELECT command_id, action, state FROM ctm_remote_command_receipts ORDER BY command_id').all();
    assert.deepEqual(rows, [
      { command_id: childId, action: 'session.activate.carried_input', state: 'completed' },
      { command_id: 'simultaneous-parent-one', action: 'session.activate', state: 'completed' },
      { command_id: 'simultaneous-parent-two', action: 'session.activate', state: 'completed' },
    ]);
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM ctm_remote_submissions').get().count, 1);
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM ctm_remote_submission_text').get().count, 1);
    const changed = await runtime.execute({
      namespace: { instanceId: 'simultaneous-instance', namespaceHash: 'b'.repeat(64) },
      message: { id: 'simultaneous-parent-three', type: 'session.activate', version: 1,
        body: { ...body, pending_text: 'changed simultaneous body' } },
      auth: { deviceId: 'simultaneous-device' },
      trustedTransport: { account_id: 'trusted-account', instance_id: 'simultaneous-instance', device_id: 'simultaneous-device' },
      authorize: async () => ({ ok: true }),
      handlers: { activateSession: async () => { effects += 1; return { ok: true }; } },
    });
    assert.equal(changed.result?.code, 'remote_command_conflict');
    assert.equal(runtime.httpStatus(changed), 409);
    assert.equal(childReserveCalls, 2, 'the explicit changed-payload conflict makes one separate reserve attempt');
    assert.equal(effects, 1);
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM ctm_remote_submissions').get().count, 1);
  } finally {
    db.close();
  }
});

test('parent completion failure after carried-child completion stays unresolved without replay', async () => {
  const db = new Database(':memory:');
  try {
    S.remoteRelayStore.ensureRemoteRelaySchema(db);
    rootDelivery.migrateRemoteCommandTestDb(db);
    let effects = 0;
    const store = {
      ...S.remoteRelayStore,
      completeRemoteCommand(connection, entry, result, at) {
        if (entry.action === 'session.activate') throw new Error('parent completion unavailable');
        return S.remoteRelayStore.completeRemoteCommand(connection, entry, result, at);
      },
    };
    const runtime = S.createRemoteCommandRuntime({
      getDb: () => db,
      remoteRelayStore: store,
      runReadPoolOp: async (_operation, payload) => S.remoteCommandQueries.hasLegacyRemoteCommandPresence(db, { commandId: payload.commandId }),
      getDbPath: () => ':memory:',
      resolveAuthContext: async () => ({ authenticated: true }),
      readDeviceToken: async () => null,
      now: () => 950,
    });
    const request = () => runtime.execute({
      namespace: { instanceId: 'boot-instance', namespaceHash: 'e'.repeat(64) },
      message: {
        id: 'parent-completion-unknown', type: 'session.activate', version: 1,
        body: { session_id: 'session-completion', pending_text: 'child completed first', pending_message_id: 'child-completion-id' },
      },
      trustedTransport: { account_id: 'account', instance_id: 'boot-instance', device_id: 'device' },
      authorize: async () => ({ ok: true }),
      handlers: { activateSession: async () => { effects += 1; return { ok: true, status: 'queued' }; } },
    });
    const first = await request();
    assert.equal(first.code, 'remote_command_unresolved');
    assert.equal(effects, 1);
    const retry = await request();
    assert.equal(retry.code, 'remote_command_unresolved');
    assert.equal(effects, 1, 'unknown parent completion cannot redispatch the completed child');
    const states = db.prepare(`SELECT action, state FROM ctm_remote_command_receipts WHERE command_id IN (?, ?)
      ORDER BY action`).all('parent-completion-unknown', 'child-completion-id');
    assert.deepEqual(states, [
      { action: 'session.activate', state: 'unknown' },
      { action: 'session.activate.carried_input', state: 'completed' },
    ]);
  } finally {
    db.close();
  }
});

test('carried input guard rejects conflicting or unsafe public child aliases before runtime storage', async () => {
  const runtime = S.createRemoteCommandRuntime({
    getDb: () => { throw new Error('guard must not touch DB'); },
    runReadPoolOp: async () => { throw new Error('guard must not use read pool'); },
    getDbPath: () => '/unused',
    resolveAuthContext: async () => ({}),
    readDeviceToken: async () => null,
  });
  const message = (body, id = 'public-parent') => ({ id, type: 'session.activate', body });
  const invalid = [
    { pending_text: 'carried' },
    { pending_text: 'carried', pending_message_id: ' ' },
    { pending_text: 'carried', pending_message_id: 123 },
    { pending_text: 'carried', pending_message_id: 'x'.repeat(161) },
    { pending_text: 'carried', pending_message_id: `remote-v2:${'a'.repeat(64)}` },
    { pending_text: 'carried', pending_message_id: 'public-parent' },
    { pending_text: 'carried', pending_message_id: `bad\u0001id` },
    { pending_text: 'carried', pending_message_id: `bad-${String.fromCharCode(0xd800)}` },
    { pending_text: 'carried', pending_message_id: 'child-one', pendingMessageId: 'child-two' },
    { pending_text: 'one', pendingText: 'two', pending_message_id: 'child-id' },
  ];
  for (const body of invalid) {
    const result = runtime.inputGuard(message(body));
    assert.equal(result.status, 400);
    assert.equal(result.payload.code, 'invalid_remote_child_id');
  }
  assert.equal(runtime.inputGuard(message({ pending_text: 'carried', pending_message_id: 'child-id' })), null);
  assert.equal(runtime.inputGuard(message({ session_id: 'session-empty' })), null,
    'activation without carried text does not need a child reservation');
  const rawInternal = runtime.inputGuard({ id: 'raw-child', type: 'session.activate.carried_input', body: {} });
  assert.equal(rawInternal.status, 400);
  assert.equal(rawInternal.payload.code, 'unknown_message_type');
  const rejected = await runtime.execute({
    namespace: { instanceId: 'instance-a', namespaceHash: 'd'.repeat(64) },
    message: message({ pending_text: 'carried' }),
    authorize: async () => { throw new Error('invalid child must be rejected before auth/storage'); },
    handlers: {},
  });
  assert.equal(rejected.status, 400);
  assert.equal(rejected.code, 'invalid_remote_child_id');
});

test('carried activation child conflicts on changed body and on a public message action', async () => {
  const db = new Database(':memory:');
  try {
    S.remoteRelayStore.ensureRemoteRelaySchema(db);
    rootDelivery.migrateRemoteCommandTestDb(db);
    const namespace = { instanceId: 'boot-instance', namespaceHash: 'b'.repeat(64) };
    let effects = 0;
    const runtime = S.createRemoteCommandRuntime({
      getDb: () => db,
      remoteRelayStore: S.remoteRelayStore,
      runReadPoolOp: async (operation, payload) => S.remoteCommandQueries.hasLegacyRemoteCommandPresence(db, { commandId: payload.commandId }),
      getDbPath: () => ':memory:',
      resolveAuthContext: async () => ({ authenticated: true }),
      readDeviceToken: async () => null,
      now: () => 800,
    });
    const execute = (id, type, text = 'child text', sessionId = 'session-one') => runtime.execute({
      namespace,
      message: {
        id, type, version: 1,
        body: type === 'session.activate'
          ? { session_id: sessionId, pending_text: text, pending_message_id: 'reused-child-id' }
          : { session_id: sessionId, text },
      },
      trustedTransport: { account_id: 'account', instance_id: namespace.instanceId, device_id: 'device' },
      authorize: async () => ({ ok: true }),
      handlers: { activateSession: async () => { effects += 1; return { ok: true, status: 'queued' }; } },
    });
    assert.equal((await execute('parent-one', 'session.activate')).ok, true);
    const changed = await execute('parent-two', 'session.activate', 'changed child text');
    assert.equal(changed.result.code, 'remote_command_conflict');
    assert.equal(runtime.httpStatus(changed), 409);
    const changedSession = await execute('parent-three', 'session.activate', 'child text', 'session-two');
    assert.equal(changedSession.result.code, 'remote_command_conflict');
    const publicClass = await execute('reused-child-id', 'session.send_message');
    assert.equal(publicClass.code, 'remote_command_conflict');
    assert.equal(effects, 1);
  } finally {
    db.close();
  }
});

test('unknown carried child leaves parent unresolved and a child authorization denial blocks callbacks', async () => {
  const db = new Database(':memory:');
  try {
    S.remoteRelayStore.ensureRemoteRelaySchema(db);
    rootDelivery.migrateRemoteCommandTestDb(db);
    const namespace = { instanceId: 'boot-instance', namespaceHash: 'c'.repeat(64) };
    let effects = 0;
    let checks = 0;
    let denyChild = true;
    let parentId = 'parent-auth-denied';
    let childId = 'child-auth-denied';
    const runtime = S.createRemoteCommandRuntime({
      getDb: () => db,
      remoteRelayStore: S.remoteRelayStore,
      runReadPoolOp: async (operation, payload) => S.remoteCommandQueries.hasLegacyRemoteCommandPresence(db, { commandId: payload.commandId }),
      getDbPath: () => ':memory:',
      resolveAuthContext: async () => ({ authenticated: true }),
      readDeviceToken: async () => null,
      now: () => 900,
    });
    const request = () => runtime.execute({
      namespace,
      message: {
        id: parentId, type: 'session.activate', version: 1,
        body: { session_id: 'session-unknown', pending_text: 'uncertain child', pending_message_id: childId },
      },
      trustedTransport: { account_id: 'account', instance_id: namespace.instanceId, device_id: 'device' },
      authorize: async () => {
        checks += 1;
        if (denyChild && checks === 4) return { ok: false, code: 'owner_session_revoked', status: 401 };
        return { ok: true };
      },
      handlers: { activateSession: async () => { effects += 1; throw new Error('private callback failure'); } },
    });
    const denied = await request();
    assert.equal(denied.code, 'remote_command_unresolved');
    assert.equal(effects, 0, 'current child authorization runs before the child callback');
    denyChild = false;
    parentId = 'parent-unknown-child';
    childId = 'unknown-child-id';
    checks = 0;
    const uncertain = await request();
    assert.equal(uncertain.code, 'remote_command_unresolved');
    assert.equal(effects, 1);
    const retry = await request();
    assert.equal(retry.code, 'remote_command_unresolved');
    assert.equal(effects, 1, 'unknown parent/child receipts never redispatch');
  } finally {
    db.close();
  }
});

test('child final authorization denial after effect leaves parent unknown and retry unresolved', async () => {
  const db = new Database(':memory:');
  try {
    S.remoteRelayStore.ensureRemoteRelaySchema(db);
    rootDelivery.migrateRemoteCommandTestDb(db);
    let effects = 0;
    let checks = 0;
    const namespace = { instanceId: 'boot-instance', namespaceHash: 'f'.repeat(64) };
    const runtime = S.createRemoteCommandRuntime({
      getDb: () => db,
      remoteRelayStore: S.remoteRelayStore,
      runReadPoolOp: async (_operation, payload) => S.remoteCommandQueries.hasLegacyRemoteCommandPresence(db, { commandId: payload.commandId }),
      getDbPath: () => ':memory:',
      resolveAuthContext: async () => ({ authenticated: true }),
      readDeviceToken: async () => null,
      now: () => 960,
    });
    const request = () => runtime.execute({
      namespace,
      message: {
        id: 'parent-child-final-denial', type: 'session.activate', version: 1,
        body: { session_id: 'session-final-denial', pending_text: 'effect before auth expires', pending_message_id: 'child-final-denial' },
      },
      trustedTransport: { account_id: 'account', instance_id: namespace.instanceId, device_id: 'device' },
      authorize: async () => {
        checks += 1;
        return checks === 5 ? { ok: false, code: 'owner_session_revoked', status: 401 } : { ok: true };
      },
      handlers: { activateSession: async () => { effects += 1; return { ok: true, status: 'queued' }; } },
    });
    const first = await request();
    assert.equal(first.code, 'remote_command_unresolved');
    assert.equal(effects, 1, 'the child callback completed before its final authorization was denied');
    const states = db.prepare(`SELECT action, state FROM ctm_remote_command_receipts WHERE command_id IN (?, ?)
      ORDER BY action`).all('parent-child-final-denial', 'child-final-denial');
    assert.deepEqual(states, [
      { action: 'session.activate', state: 'unknown' },
      { action: 'session.activate.carried_input', state: 'completed' },
    ]);
    const retry = await request();
    assert.equal(retry.code, 'remote_command_unresolved');
    assert.equal(effects, 1, 'the parent cannot replay a completed child while reconciliation is pending');
  } finally {
    db.close();
  }
});

test('recreated runtime reconciles unknown parent from the exact completed carried child without redispatch', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-parent-proof-'));
  const dbPath = path.join(tempDir, 'commands.db');
  const db = new Database(dbPath);
  const readPool = S.createReadPoolClient({ size: 1, requestTimeoutMs: 10000 });
  try {
    await readPool.start();
    S.remoteRelayStore.ensureRemoteRelaySchema(db);
    rootDelivery.migrateRemoteCommandTestDb(db);
    const namespace = { instanceId: 'boot-instance', namespaceHash: '9'.repeat(64) };
    const parentId = 'parent-reconcile-once';
    const childId = 'child-reconcile-once';
    const body = {
      session_id: 'session-reconcile', pending_text: 'private-looking remote-v2:secret-id',
      pending_message_id: childId, payload: { text: `remote-v2:${'a'.repeat(64)}` },
    };
    let effects = 0;
    let failedParentCompletion = false;
    let childReads = 0;
    const relayStore = {
      ...S.remoteRelayStore,
      completeRemoteCommand(database, entry, result, now) {
        if (entry.commandId === parentId && entry.action === 'session.activate' && !failedParentCompletion) {
          failedParentCompletion = true;
          throw new Error('injected one-time owner RPC failure');
        }
        return S.remoteRelayStore.completeRemoteCommand(database, entry, result, now);
      },
    };
    const makeRuntime = () => S.createRemoteCommandRuntime({
      getDb: () => db,
      remoteRelayStore: relayStore,
      runReadPoolOp: async (operation, payload) => {
        if (operation === 'getRemoteCommandReceipt') childReads += 1;
        if (operation === 'getRemoteCommandReceipt') return readPool.request(operation, payload);
        return S.remoteCommandQueries.hasLegacyRemoteCommandPresence(db, { commandId: payload.commandId });
      },
      getDbPath: () => dbPath,
      resolveAuthContext: async () => ({ authenticated: true }),
      readDeviceToken: async () => null,
      now: () => 970,
    });
    const request = (runtime) => runtime.execute({
      namespace,
      message: { id: parentId, type: 'session.activate', version: 1, body },
      trustedTransport: { account_id: 'account', instance_id: namespace.instanceId, device_id: 'device' },
      authorize: async () => ({ ok: true }),
      handlers: { activateSession: async () => {
        effects += 1;
        return { ok: true, queued: true, status: 'activating', submission_id: childId, text: body.pending_text };
      } },
    });

    const first = await request(makeRuntime());
    assert.equal(first.code, 'remote_command_unresolved');
    assert.equal(effects, 1);
    assert.equal(db.prepare('SELECT state FROM ctm_remote_command_receipts WHERE command_id = ?')
      .get(parentId).state, 'unknown');
    assert.equal(db.prepare('SELECT state FROM ctm_remote_command_receipts WHERE command_id = ?')
      .get(childId).state, 'completed');

    const recovered = await request(makeRuntime());
    assert.equal(recovered.ok, true);
    assert.equal(recovered.duplicate, true);
    assert.equal(recovered.type, 'session.activate');
    assert.equal(recovered.result.status, 'activating');
    assert.equal(recovered.result.submission_id, childId);
    assert.equal(recovered.result.text, body.pending_text);
    assert.equal(effects, 1, 'reconciliation reads the completed child and never repeats its effect');
    assert.equal(childReads, 1, 'the recreated runtime uses the exact scoped child-receipt read');
    assert.equal(db.prepare('SELECT state FROM ctm_remote_command_receipts WHERE command_id = ?')
      .get(parentId).state, 'completed');
  } finally {
    await readPool.close();
    db.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('carried-child reconciliation rejects corrupt, incomplete, and mismatched child receipts', async () => {
  const invalidations = [
    ['namespace', (db) => db.prepare('UPDATE ctm_remote_command_receipts SET namespace_hash = ? WHERE command_id = ?').run('a'.repeat(64), 'proof-child')],
    ['command id', (db) => db.prepare('UPDATE ctm_remote_command_receipts SET command_id = ? WHERE command_id = ?').run('other-child', 'proof-child')],
    ['instance', (db) => db.prepare('UPDATE ctm_remote_command_receipts SET instance_id = ? WHERE command_id = ?').run('other-instance', 'proof-child')],
    ['action', (db) => db.prepare('UPDATE ctm_remote_command_receipts SET action = ? WHERE command_id = ?').run('session.read', 'proof-child')],
    ['session', (db) => db.prepare('UPDATE ctm_remote_command_receipts SET session_id = ? WHERE command_id = ?').run('other-session', 'proof-child')],
    ['payload hash', (db) => db.prepare('UPDATE ctm_remote_command_receipts SET payload_hash = ? WHERE command_id = ?').run('a'.repeat(64), 'proof-child')],
    ['claim nonce', (db) => db.prepare('UPDATE ctm_remote_command_receipts SET claim_nonce = ? WHERE command_id = ?').run('', 'proof-child')],
    ['reserved state', (db) => db.prepare('UPDATE ctm_remote_command_receipts SET state = ? WHERE command_id = ?').run('reserved', 'proof-child')],
    ['unknown state', (db) => db.prepare('UPDATE ctm_remote_command_receipts SET state = ? WHERE command_id = ?').run('unknown', 'proof-child')],
    ['missing result', (db) => db.prepare('UPDATE ctm_remote_command_receipts SET result_json = NULL WHERE command_id = ?').run('proof-child')],
    ['corrupt result JSON', (db) => db.prepare('UPDATE ctm_remote_command_receipts SET result_json = ? WHERE command_id = ?').run('{broken', 'proof-child')],
    ['wrong wrapper type', (db) => db.prepare('UPDATE ctm_remote_command_receipts SET result_json = ? WHERE command_id = ?').run(JSON.stringify({ ok: true, type: 'session.activate', result: { ok: true, queued: true, status: 'activating', submission_id: 'proof-child' } }), 'proof-child')],
    ['false wrapper', (db) => db.prepare('UPDATE ctm_remote_command_receipts SET result_json = ? WHERE command_id = ?').run(JSON.stringify({ ok: false, type: 'session.activate.carried_input', result: { ok: true, queued: true, status: 'activating', submission_id: 'proof-child' } }), 'proof-child')],
    ['false raw result', (db) => db.prepare('UPDATE ctm_remote_command_receipts SET result_json = ? WHERE command_id = ?').run(JSON.stringify({ ok: true, type: 'session.activate.carried_input', result: { ok: false, queued: true, status: 'activating', submission_id: 'proof-child' } }), 'proof-child')],
    ['not queued', (db) => db.prepare('UPDATE ctm_remote_command_receipts SET result_json = ? WHERE command_id = ?').run(JSON.stringify({ ok: true, type: 'session.activate.carried_input', result: { ok: true, queued: false, status: 'activating', submission_id: 'proof-child' } }), 'proof-child')],
    ['unsupported status', (db) => db.prepare('UPDATE ctm_remote_command_receipts SET result_json = ? WHERE command_id = ?').run(JSON.stringify({ ok: true, type: 'session.activate.carried_input', result: { ok: true, queued: true, status: 'queued', submission_id: 'proof-child' } }), 'proof-child')],
    ['wrong submission id', (db) => db.prepare('UPDATE ctm_remote_command_receipts SET result_json = ? WHERE command_id = ?').run(JSON.stringify({ ok: true, type: 'session.activate.carried_input', result: { ok: true, queued: true, status: 'activating', submission_id: 'different-child' } }), 'proof-child')],
    ['missing receipt', (db) => db.prepare('DELETE FROM ctm_remote_command_receipts WHERE command_id = ?').run('proof-child')],
  ];

  for (const [label, invalidate] of invalidations) {
    const db = new Database(':memory:');
    try {
      S.remoteRelayStore.ensureRemoteRelaySchema(db);
      rootDelivery.migrateRemoteCommandTestDb(db);
      const namespace = { instanceId: 'proof-instance', namespaceHash: '8'.repeat(64) };
      let failParentOnce = true;
      let effects = 0;
      const relayStore = {
        ...S.remoteRelayStore,
        completeRemoteCommand(database, entry, result, now) {
          if (entry.commandId === 'proof-parent' && failParentOnce) {
            failParentOnce = false;
            throw new Error('injected transient parent completion failure');
          }
          return S.remoteRelayStore.completeRemoteCommand(database, entry, result, now);
        },
      };
      const makeRuntime = () => S.createRemoteCommandRuntime({
        getDb: () => db,
        remoteRelayStore: relayStore,
        runReadPoolOp: async (operation, payload) => operation === 'getRemoteCommandReceipt'
          ? S.remoteCommandStore.getRemoteCommandReceipt(db, payload)
          : S.remoteCommandQueries.hasLegacyRemoteCommandPresence(db, { commandId: payload.commandId }),
        getDbPath: () => ':memory:',
        resolveAuthContext: async () => ({ authenticated: true }),
        readDeviceToken: async () => null,
        now: () => 980,
      });
      const request = () => makeRuntime().execute({
        namespace,
        message: {
          id: 'proof-parent', type: 'session.activate', version: 1,
          body: { session_id: 'proof-session', pending_text: 'proof input', pending_message_id: 'proof-child' },
        },
        authorize: async () => ({ ok: true }),
        handlers: { activateSession: async () => {
          effects += 1;
          return { ok: true, queued: true, status: 'activating', submission_id: 'proof-child' };
        } },
      });
      assert.equal((await request()).code, 'remote_command_unresolved', `${label}: parent completion was injected to fail`);
      invalidate(db);
      const retry = await request();
      assert.equal(retry.code, 'remote_command_unresolved', `${label}: bad proof stays unresolved`);
      assert.equal(Object.hasOwn(retry, 'result'), false, `${label}: no child result is disclosed`);
      assert.equal(effects, 1, `${label}: the effect is never replayed`);
      assert.equal(db.prepare('SELECT state FROM ctm_remote_command_receipts WHERE command_id = ?')
        .get('proof-parent').state, 'unknown', `${label}: parent is not completed`);
    } finally {
      db.close();
    }
  }
});

test('incomplete or transient carried-child proof stays retryable until exact completion appears', async () => {
  async function exercise(kind) {
    const db = new Database(':memory:');
    try {
      S.remoteRelayStore.ensureRemoteRelaySchema(db);
      rootDelivery.migrateRemoteCommandTestDb(db);
      const namespace = { instanceId: `proof-${kind}`, namespaceHash: kind === 'child' ? '6'.repeat(64) : '7'.repeat(64) };
      const parentId = `recover-parent-${kind}`;
      const childId = `recover-child-${kind}`;
      let effects = 0;
      let failParentCompletion = kind === 'read';
      let failChildCompletion = kind === 'child';
      let childReservations = 0;
      let failReadOnce = kind === 'read';
      const relayStore = {
        ...S.remoteRelayStore,
        reserveRemoteCommand(database, entry, now) {
          if (entry.commandId === childId) childReservations += 1;
          return S.remoteRelayStore.reserveRemoteCommand(database, entry, now);
        },
        completeRemoteCommand(database, entry, result, now) {
          if (entry.commandId === parentId && failParentCompletion) {
            failParentCompletion = false;
            throw new Error('injected transient parent completion failure');
          }
          if (entry.commandId === childId && failChildCompletion) {
            failChildCompletion = false;
            throw new Error('injected transient child completion failure');
          }
          return S.remoteRelayStore.completeRemoteCommand(database, entry, result, now);
        },
      };
      const makeRuntime = () => S.createRemoteCommandRuntime({
        getDb: () => db,
        remoteRelayStore: relayStore,
        runReadPoolOp: async (operation, payload) => {
          if (operation === 'getRemoteCommandReceipt') {
            if (failReadOnce) { failReadOnce = false; throw new Error('transient readonly worker failure'); }
            return S.remoteCommandStore.getRemoteCommandReceipt(db, {
              namespaceHash: payload.namespaceHash, commandId: payload.commandId,
            });
          }
          return S.remoteCommandQueries.hasLegacyRemoteCommandPresence(db, { commandId: payload.commandId });
        },
        getDbPath: () => ':memory:',
        resolveAuthContext: async () => ({ authenticated: true }),
        readDeviceToken: async () => null,
        now: () => 990,
      });
      const request = () => makeRuntime().execute({
        namespace,
        message: {
          id: parentId, type: 'session.activate', version: 1,
          body: { session_id: 'recover-session', pending_text: 'recover input', pending_message_id: childId },
        },
        authorize: async () => ({ ok: true }),
        handlers: { activateSession: async () => {
          effects += 1;
          return { ok: true, queued: true, status: 'activating', submission_id: childId };
        } },
      });

      assert.equal((await request()).code, 'remote_command_unresolved', `${kind}: first parent completion is uncertain`);
      assert.equal(effects, 1);
      const childRow = db.prepare('SELECT * FROM ctm_remote_command_receipts WHERE command_id = ?').get(childId);
      const childEntry = {
        namespaceHash: childRow.namespace_hash, commandId: childRow.command_id,
        instanceId: childRow.instance_id, action: childRow.action, sessionId: childRow.session_id,
        payloadHash: childRow.payload_hash, claimNonce: childRow.claim_nonce,
      };
      if (kind === 'child') assert.equal(childRow.state, 'unknown');

      const failedProof = await request();
      assert.equal(failedProof.code, 'remote_command_unresolved', `${kind}: incomplete/read-failed proof stays unresolved`);
      const parentAfterFailedProof = db.prepare('SELECT state, reason FROM ctm_remote_command_receipts WHERE command_id = ?').get(parentId);
      assert.equal(parentAfterFailedProof.state, 'unknown');
      assert.notEqual(parentAfterFailedProof.reason, 'reconciliation_required',
        `${kind}: an absent or transiently unreadable child does not poison later proof`);
      assert.equal(effects, 1);
      assert.equal(childReservations, 1, `${kind}: same-parent proof retry does not reacquire or redispatch the child`);

      if (kind === 'child') {
        const exactChildResult = {
          ok: true,
          type: 'session.activate.carried_input',
          result: { ok: true, queued: true, status: 'activating', submission_id: childId },
        };
        const completed = S.remoteRelayStore.completeRemoteCommand(db, childEntry, exactChildResult, 991);
        assert.equal(completed.state, 'completed', 'the original child claim nonce completes its retained reservation');
      }
      const recovered = await request();
      assert.equal(recovered.ok, true, `${kind}: later exact child proof recovers parent`);
      assert.equal(recovered.duplicate, true);
      assert.equal(recovered.result.submission_id, childId);
      assert.equal(effects, 1);
      assert.equal(childReservations, 1);
      assert.equal(db.prepare('SELECT state FROM ctm_remote_command_receipts WHERE command_id = ?').get(parentId).state, 'completed');
    } finally {
      db.close();
    }
  }

  await exercise('child');
  await exercise('read');
});
'use strict';
const S = require('../state');
const rootDelivery = require('../parts/01-root-delivery');
const test = require('node:test');
const assert = require('node:assert');
const Database = require('better-sqlite3');



test('Root prompt admission preserves flat coordinator authorization denials before dispatch', async () => {
  for (const denial of [
    { ok: false, code: 'owner_session_revoked', status: 401 },
    { ok: false, code: 'remote_command_auth_unavailable', status: 503 },
    { ok: false, code: 'owner_auth_unavailable', status: 503 },
    // step_up_required was retired and is no longer an approved coordinator denial code.
  ]) {
    const fixture = rootDelivery.createRootAdmissionFixture({
      freshContext: async (_client, expectedNamespace, { namespace, instanceId }) => {
        if (expectedNamespace) return denial;
        return { ok: true, namespace, actualInstanceId: instanceId };
      },
    });
    try {
      const result = await fixture.admission.submit({}, 'session-admission', 'prompt', {
        clientMessageId: `deny-${denial.status}`, source: 'http',
      });
      assert.equal(result.response.code, denial.code);
      assert.equal(result.response.status, denial.status);
      assert.equal(fixture.calls.record, 0);
      assert.equal(fixture.calls.runtime, 0);
      assert.equal(fixture.calls.proof, 0);
      assert.equal(result.admission, null);
      assert.equal(S.remoteCommandStore.getRemoteCommandReceipt(fixture.db, {
        namespaceHash: fixture.namespace.namespaceHash, commandId: `deny-${denial.status}`,
      }), null);
    } finally { fixture.db.close(); }
  }
});

test('Root prompt admission preserves instance identity loss as remote-command auth unavailable after held context refresh', async () => {
  const entered = rootDelivery.deferred();
  const release = rootDelivery.deferred();
  let currentInstanceId = 'admission-instance';
  const fixture = rootDelivery.createRootAdmissionFixture({
    getInstanceId: () => currentInstanceId,
    freshContext: async (_client, expectedNamespace, { namespace, instanceId }) => {
      if (!expectedNamespace) return { ok: true, namespace, actualInstanceId: instanceId };
      entered.resolve();
      await release.promise;
      return { ok: true, namespace: expectedNamespace, actualInstanceId: instanceId };
    },
  });
  try {
    const pending = fixture.admission.submit({}, 'session-admission', 'prompt', {
      clientMessageId: 'identity-change-denial', source: 'http',
    });
    await entered.promise;
    currentInstanceId = 'changed-instance';
    release.resolve();
    const result = await pending;
    assert.equal(result.response.code, 'remote_command_auth_unavailable');
    assert.equal(result.response.status, 503);
    assert.equal(fixture.calls.record, 0);
    assert.equal(fixture.calls.runtime, 0);
    assert.equal(fixture.calls.proof, 0);
    assert.equal(result.admission, null);
    assert.equal(S.remoteCommandStore.getRemoteCommandReceipt(fixture.db, {
      namespaceHash: fixture.namespace.namespaceHash, commandId: 'identity-change-denial',
    }), null);
  } finally {
    release.resolve();
    fixture.db.close();
  }
});

test('Root prompt admission keeps a completed accepted proof after later authorization denial without disclosing it', async () => {
  let fixture;
  fixture = rootDelivery.createRootAdmissionFixture({
    freshContext: async (_client, expectedNamespace, { namespace, instanceId }) => {
      if (fixture.calls.complete > 0) return { ok: false, code: 'owner_session_revoked', status: 401 };
      return { ok: true, namespace: expectedNamespace || namespace, actualInstanceId: instanceId };
    },
  });
  try {
    const result = await fixture.admission.submit({}, 'session-admission', 'accepted prompt', {
      clientMessageId: 'post-complete-denial', source: 'http',
    });
    assert.equal(result.response.code, 'owner_session_revoked');
    assert.equal(result.response.status, 401);
    assert.equal(Object.hasOwn(result.response, 'result'), false);
    assert.equal(fixture.calls.record, 1);
    assert.equal(fixture.calls.runtime, 1);
    assert.equal(fixture.calls.complete, 1);
    assert.equal(fixture.calls.proof, 1);
    assert.ok(S.getCommittedRootAdmission(result.admission));
  } finally { fixture.db.close(); }
});

test('Root prompt admission rejects a changed private dispatch receipt before recording or runtime effects', async () => {
  const fixture = rootDelivery.createRootAdmissionFixture({
    coordinatorWrap: (base) => ({
      execute: (request) => base.execute({
        ...request,
        dispatch: (message, commandId) => request.dispatch({
          ...message, id: `remote-v2:${'a'.repeat(64)}`,
        }, commandId),
      }),
    }),
  });
  try {
    const result = await fixture.admission.submit({}, 'session-admission', 'prompt', {
      clientMessageId: 'changed-private-id', source: 'http',
    });
    assert.equal(result.response.ok, false);
    assert.equal(fixture.calls.record, 0);
    assert.equal(fixture.calls.runtime, 0);
    assert.equal(fixture.calls.proof, 0);
    assert.equal(result.admission, null);
  } finally { fixture.db.close(); }
});

test('Root prompt admission rejects coercible non-string namespace hashes before target capture', async () => {
  const fixture = rootDelivery.createRootAdmissionFixture({
    freshContext: async (_client, expectedNamespace, { instanceId }) => ({
      ok: true,
      namespace: expectedNamespace || { instanceId, namespaceHash: { toString: () => 'f'.repeat(64) } },
      actualInstanceId: instanceId,
    }),
  });
  try {
    const result = await fixture.admission.submit({}, 'session-admission', 'prompt', {
      clientMessageId: 'coercible-namespace', source: 'http',
    });
    assert.equal(result.response.code, 'remote_command_auth_unavailable');
    assert.equal(fixture.calls.target, 0);
    assert.equal(fixture.calls.record, 0);
    assert.equal(fixture.calls.runtime, 0);
    assert.equal(fixture.calls.proof, 0);
  } finally { fixture.db.close(); }
});

test('Root prompt admission namespaces identical public ids and treats exact retries as duplicates', async () => {
  const db = new Database(':memory:');
  const first = rootDelivery.createRootAdmissionFixture({ db, namespaceHash: 'a'.repeat(64) });
  const second = rootDelivery.createRootAdmissionFixture({ db, namespaceHash: 'b'.repeat(64) });
  try {
    const firstResult = await first.admission.submit({}, 'session-admission', 'same prompt', {
      clientMessageId: 'same-public-id', source: 'http', attachments: [{ name: 'a' }],
    });
    const secondResult = await second.admission.submit({}, 'session-admission', 'same prompt', {
      clientMessageId: 'same-public-id', source: 'http', attachments: [{ name: 'a' }],
    });
    assert.equal(firstResult.response.ok, true);
    assert.equal(secondResult.response.ok, true);
    assert.notEqual(firstResult.admission, secondResult.admission);
    assert.notEqual(S.getCommittedRootAdmission(firstResult.admission).metadata.receiptId,
      S.getCommittedRootAdmission(secondResult.admission).metadata.receiptId);
    assert.equal(first.calls.record, 1);
    assert.equal(second.calls.record, 1);

    const duplicate = await first.admission.submit({}, 'session-admission', 'same prompt', {
      clientMessageId: 'same-public-id', source: 'http', attachments: [{ name: 'a' }],
    });
    assert.equal(duplicate.response.duplicate, true);
    assert.equal(duplicate.admission, null);
    assert.equal(first.calls.record, 1);
    assert.equal(first.calls.runtime, 1);
    assert.equal(first.calls.complete, 1);
    assert.equal(first.calls.proof, 1);

    for (const changed of [
      { text: 'changed prompt', source: 'http', attachments: [{ name: 'a' }], sessionId: 'session-admission' },
      { text: 'same prompt', source: 'cli', attachments: [{ name: 'a' }], sessionId: 'session-admission' },
      { text: 'same prompt', source: 'http', attachments: [{ name: 'b' }], sessionId: 'session-admission' },
      { text: 'same prompt', source: 'http', attachments: [{ name: 'a' }], sessionId: 'other-session' },
    ]) {
      const conflict = await first.admission.submit({}, changed.sessionId, changed.text, {
        clientMessageId: 'same-public-id', source: changed.source, attachments: changed.attachments,
      });
      assert.equal(conflict.response.code, 'remote_command_conflict');
      assert.equal(conflict.response.status, 409);
      assert.equal(conflict.admission, null);
    }
    assert.equal(first.calls.record, 1);
    assert.equal(first.calls.runtime, 1);
    assert.equal(first.calls.complete, 1);
    assert.equal(first.calls.proof, 1);
  } finally { db.close(); }
});

test('Root prompt admission rejects malformed or unconfirmed durable submission records before runtime acceptance', async () => {
  const variants = ['null', 'message_id', 'session_id', 'message_type', 'text_hash', 'expires_at', 'missing_expiry', 'throw'];
  for (const variant of variants) {
    const fixture = rootDelivery.createRootAdmissionFixture({
      createSubmissionRecord: async (sessionId, text, options) => {
        const row = await fixture.recordSubmission(sessionId, text, options);
        if (variant === 'throw') throw new Error('controlled record seam failure');
        if (variant === 'null') return null;
        if (variant === 'missing_expiry') {
          fixture.db.prepare('UPDATE ctm_remote_submissions SET expires_at = NULL WHERE message_id = ?').run(options.messageId);
          return S.remoteRelayStore.getRemoteSubmission(fixture.db, options.messageId);
        }
        if (variant === 'expires_at') return { ...row, expires_at: row.expires_at + 1 };
        const field = variant;
        return { ...row, [field]: field === 'text_hash' ? '0'.repeat(32)
          : field === 'message_id' ? 'wrong-private-id'
            : field === 'session_id' ? 'wrong-session'
              : 'wrong-message-type' };
      },
    });
    try {
      const result = await fixture.admission.submit({}, 'session-admission', 'record prompt', {
        clientMessageId: `bad-record-${variant}`, source: 'http',
      });
      assert.equal(fixture.calls.record, 1, variant);
      assert.equal(fixture.calls.runtime, 0, variant);
      assert.equal(fixture.calls.proof, 0, variant);
      assert.equal(result.admission, null, variant);
      const receipt = S.remoteCommandStore.getRemoteCommandReceipt(fixture.db, {
        namespaceHash: fixture.namespace.namespaceHash, commandId: `bad-record-${variant}`,
      });
      assert.equal(receipt?.result?.result?.root_job, undefined, variant);
    } finally { fixture.db.close(); }
  }
});

test('Root prompt admission treats null, false, and thrown runtime acceptance as non-accepted', async () => {
  for (const outcome of ['null', 'false', 'throw']) {
    const fixture = rootDelivery.createRootAdmissionFixture({
      recordRuntimeAccepted: async () => {
        if (outcome === 'throw') throw new Error('controlled runtime seam failure');
        return outcome === 'null' ? null : false;
      },
    });
    try {
      const result = await fixture.admission.submit({}, 'session-admission', 'runtime prompt', {
        clientMessageId: `bad-runtime-${outcome}`, source: 'http',
      });
      assert.equal(fixture.calls.record, 1, outcome);
      assert.equal(fixture.calls.runtime, 1, outcome);
      assert.equal(fixture.calls.proof, 0, outcome);
      assert.equal(result.admission, null, outcome);
      const receipt = S.remoteCommandStore.getRemoteCommandReceipt(fixture.db, {
        namespaceHash: fixture.namespace.namespaceHash, commandId: `bad-runtime-${outcome}`,
      });
      assert.equal(receipt?.result?.result?.root_job, undefined, outcome);
      if (outcome === 'throw') assert.equal(receipt.state, 'unknown');
    } finally { fixture.db.close(); }
  }
});

test('Root prompt admission leaves reserved, unknown, legacy-present, invalid-id, and private-prefix commands undispatched', async () => {
  for (const state of ['reserved', 'unknown', 'legacy']) {
    const fixture = rootDelivery.createRootAdmissionFixture();
    const commandId = `preexisting-${state}`;
    try {
      if (state === 'legacy') {
        S.remoteRelayStore.upsertRemoteSubmission(fixture.db, {
          messageId: commandId, sessionId: 'session-admission', messageType: S.ROOT_PROMPT_ACTION,
          text: 'same prompt', status: 'received', createdAt: 10,
        }, 10);
      } else {
        const intent = S.rootPromptIntent.captureRootPromptIntent({
          sessionId: 'session-admission', text: 'same prompt', source: 'http', attachments: [],
        }, { maxPromptBytes: 2 * 1024 * 1024 });
        const entry = {
          namespaceHash: fixture.namespace.namespaceHash, commandId, instanceId: fixture.namespace.instanceId,
          action: S.ROOT_PROMPT_ACTION, sessionId: 'session-admission',
          payloadHash: S.remoteCommandStore.remoteCommandPayloadHash(intent.body), claimNonce: `seed-${state}`,
        };
        S.remoteCommandStore.reserveRemoteCommand(fixture.db, entry, 10);
        if (state === 'unknown') S.remoteCommandStore.markRemoteCommandUnknown(fixture.db, entry, 'dispatch_unresolved', 11);
      }
      const result = await fixture.admission.submit({}, 'session-admission', 'same prompt', {
        clientMessageId: commandId, source: 'http', attachments: [],
      });
      assert.equal(result.response.code, 'remote_command_unresolved', state);
      assert.equal(result.admission, null, state);
      assert.equal(fixture.calls.record, 0, state);
      assert.equal(fixture.calls.runtime, 0, state);
      assert.equal(fixture.calls.proof, 0, state);
      const receipt = S.remoteCommandStore.getRemoteCommandReceipt(fixture.db, {
        namespaceHash: fixture.namespace.namespaceHash, commandId,
      });
      assert.equal(receipt?.result?.result?.root_job, undefined, state);
    } finally { fixture.db.close(); }
  }

  for (const clientMessageId of ['', `remote-v2:${'a'.repeat(64)}`]) {
    const fixture = rootDelivery.createRootAdmissionFixture();
    try {
      const result = await fixture.admission.submit({}, 'session-admission', 'prompt', {
        clientMessageId, source: 'http',
      });
      assert.equal(result.admission, null);
      assert.equal(fixture.calls.target, 0);
      assert.equal(fixture.calls.record, 0);
      assert.equal(fixture.calls.runtime, 0);
      assert.equal(fixture.calls.proof, 0);
      assert.equal(fixture.db.prepare('SELECT COUNT(*) AS count FROM ctm_remote_command_receipts').get().count, 0);
    } finally { fixture.db.close(); }
  }
});

test('Root prompt admission rejects absent, throwing, tuple-mismatched, and corrupt metadata as committed admission proof', async () => {
  const cases = [
    { name: 'missing', mutate: () => null },
    { name: 'throws', mutate: () => { throw new Error('controlled proof seam failure'); } },
    ...[
      ['namespaceHash', '0'.repeat(64)], ['commandId', 'other-command'], ['instanceId', 'other-instance'],
      ['sessionId', 'other-session'], ['intentHash', '0'.repeat(64)],
    ].map(([field, value]) => ({ name: `selector-${field}`, selector: (selector) => ({ ...selector, [field]: value }) })),
    ...[
      ['receiptId', 'wrong-receipt'], ['textHash', '0'.repeat(64)], ['textBytes', 999], ['source', 'cli'],
      ['expiresAt', 86_400_021],
    ].map(([field, value]) => ({ name: `metadata-${field}`, metadata: (metadata) => ({ ...metadata, [field]: value }) })),
    ...[
      ['namespaceHash', '0'.repeat(64)], ['commandId', 'other-command'], ['instanceId', 'other-instance'],
      ['sessionId', 'other-session'], ['intentHash', '0'.repeat(64)],
    ].map(([field, value]) => ({
      name: `returned-${field}`, returnedDto: (metadata) => ({ ...metadata, [field]: value }),
    })),
  ];
  for (const scenario of cases) {
    const db = new Database(':memory:');
    const diagnostics = [];
    let returnedOriginalDto = null;
    let returnedSelector = null;
    let reachedReturnedMutation = false;
    const fixture = rootDelivery.createRootAdmissionFixture({ db, readAcceptedMetadata: (selector) => {
      if (scenario.mutate) return scenario.mutate(selector);
      const selected = scenario.selector ? scenario.selector(selector) : selector;
      const metadata = S.rootJobQueries.getAcceptedRootJobMetadata(db, selected);
      if (scenario.returnedDto) {
        returnedOriginalDto = metadata;
        if (!metadata) return metadata;
        returnedSelector = { ...selected };
        const corrupted = scenario.returnedDto(metadata);
        reachedReturnedMutation = true;
        return corrupted;
      }
      return metadata && scenario.metadata ? scenario.metadata(metadata) : metadata;
    },
    // A diagnostic sink that throws must never change the
    // outcome (one scenario exercises exactly that).
    reportDiagnostic: (event) => {
      diagnostics.push(event);
      if (scenario.name === 'throws') throw new Error('diagnostic sink unavailable');
    } });
    try {
      const result = await fixture.admission.submit({}, 'session-admission', 'proof prompt', {
        clientMessageId: `proof-${scenario.name}`, source: 'http',
      });
      if (scenario.returnedDto) {
        assert.ok(returnedOriginalDto, `${scenario.name}: original selector returned a real DTO`);
        assert.equal(reachedReturnedMutation, true, `${scenario.name}: returned DTO field was mutated`);
        assert.deepEqual({
          namespaceHash: returnedOriginalDto.namespaceHash,
          commandId: returnedOriginalDto.commandId,
          instanceId: returnedOriginalDto.instanceId,
          sessionId: returnedOriginalDto.sessionId,
          intentHash: returnedOriginalDto.intentHash,
        }, returnedSelector, `${scenario.name}: query returned the original valid tuple`);
      }
      assert.equal(result.admission, null, scenario.name);
      assert.equal(fixture.calls.record, 1, scenario.name);
      assert.equal(fixture.calls.runtime, 1, scenario.name);
      assert.equal(fixture.calls.proof, 1, scenario.name);
      // A fresh dispatched admission whose committed metadata
      // cannot be reproduced is a typed handoff failure, never the cached
      // acceptance that would tell the client its prompt is on its way. The
      // committed historical record itself is untouched and nothing is recreated
      // from the database.
      assert.equal(result.response.code, 'root_admission_metadata_unavailable', scenario.name);
      assert.equal(result.response.recoveryAction, 'resend', scenario.name);
      assert.equal(result.response.status, 503, scenario.name);
      assert.deepEqual(diagnostics.map((event) => [event.phase, event.code]),
        [['admission_metadata', 'root_admission_metadata_unavailable']], scenario.name);
      const allowedKeys = new Set(['phase', 'code', 'errorKind', 'nativeHandleOpen',
        'nativeHandleClosed', 'failureClass', 'sourceFile', 'sourceLine']);
      for (const key of Object.keys(diagnostics[0])) {
        assert.ok(allowedKeys.has(key), `${scenario.name}: bounded diagnostic field ${key}`);
      }
      assert.doesNotMatch(JSON.stringify(diagnostics),
        /controlled proof seam failure|\/Users\/|ctm_remote|SELECT/u, scenario.name);
    } finally { db.close(); }
  }
});

test('Root prompt admission rechecks native database and instance identity after held producer phases', async () => {
  for (const phase of ['record', 'runtime', 'proof']) {
    for (const changed of ['database', 'instance']) {
      const db = new Database(':memory:');
      const replacementDb = new Database(':memory:');
      S.remoteRelayStore.ensureRemoteRelaySchema(replacementDb);
      rootDelivery.migrateRemoteCommandTestDb(replacementDb);
      let currentDb = db;
      let currentInstanceId = 'admission-instance';
      const entered = rootDelivery.deferred();
      const release = rootDelivery.deferred();
      let fixture;
      const hooks = {};
      if (phase === 'record') hooks.createSubmissionRecord = async (...args) => {
        const result = await fixture.recordSubmission(...args);
        entered.resolve(); await release.promise; return result;
      };
      if (phase === 'runtime') hooks.recordRuntimeAccepted = async (...args) => {
        const result = await fixture.acceptRuntimeInput(...args);
        entered.resolve(); await release.promise; return result;
      };
      if (phase === 'proof') hooks.readAcceptedMetadata = async (...args) => {
        const result = await fixture.readMetadata(...args);
        entered.resolve(); await release.promise; return result;
      };
      fixture = rootDelivery.createRootAdmissionFixture({ ...hooks, db,
        getDb: () => currentDb, getInstanceId: () => currentInstanceId });
      try {
        const pending = fixture.admission.submit({}, 'session-admission', `held-${phase}`, {
          clientMessageId: `held-${phase}-${changed}`, source: 'http',
        });
        await entered.promise;
        if (changed === 'database') currentDb = replacementDb;
        else currentInstanceId = 'changed-instance';
        release.resolve();
        const result = await pending;
        assert.equal(result.admission, null, `${phase}/${changed}`);
        assert.equal(fixture.calls[phase === 'record' ? 'record' : phase === 'runtime' ? 'runtime' : 'proof'], 1);
        if (phase === 'record') {
          assert.equal(fixture.calls.runtime, 0); assert.equal(fixture.calls.proof, 0);
        } else if (phase === 'runtime') {
          assert.equal(fixture.calls.proof, 0);
        }
      } finally {
        release.resolve();
        db.close(); replacementDb.close();
      }
    }
  }
});

test('Root prompt admission constructor is inert and genuine committed handle tracks live database and instance', async () => {
  const db = new Database(':memory:');
  const replacementDb = new Database(':memory:');
  S.remoteRelayStore.ensureRemoteRelaySchema(replacementDb);
  rootDelivery.migrateRemoteCommandTestDb(replacementDb);
  let currentDb = db;
  let currentInstanceId = 'admission-instance';
  let dbReads = 0;
  let instanceReads = 0;
  const fixture = rootDelivery.createRootAdmissionFixture({ db,
    getDb: () => { dbReads += 1; return currentDb; },
    getInstanceId: () => { instanceReads += 1; return currentInstanceId; },
  });
  try {
    assert.equal(dbReads, 0);
    assert.equal(instanceReads, 0);
    const result = await fixture.admission.submit({}, 'session-admission', 'current handle', {
      clientMessageId: 'current-handle', source: 'http',
    });
    const committed = S.getCommittedRootAdmission(result.admission);
    assert.ok(committed);
    assert.equal(committed.isCurrent(), true);
    currentDb = replacementDb;
    assert.equal(committed.isCurrent(), false);
    currentDb = db;
    currentInstanceId = 'changed-instance';
    assert.equal(committed.isCurrent(), false);
  } finally { db.close(); replacementDb.close(); }
});

test('Root prompt admission carries the full configured UTF-8 input through the small intent and readonly proof', async () => {
  const configuredBytes = 2 * 1024 * 1024;
  const normalizedPrefix = 'é\u0000\uD800\n';
  const normalizedText = normalizedPrefix + 'x'.repeat(configuredBytes - Buffer.byteLength(normalizedPrefix, 'utf8'));
  const submittedText = normalizedText.replace('\n', '\r\n');
  const captured = { record: null, runtime: null, body: null };
  let fixture;
  const nested = { leaf: 'deep attachment' };
  let deep = nested;
  for (let i = 0; i < 80; i += 1) deep = { child: deep };
  const attachments = [deep];
  fixture = rootDelivery.createRootAdmissionFixture({
    createSubmissionRecord: async (sessionId, text, options) => {
      captured.record = { sessionId, text, options };
      return fixture.recordSubmission(sessionId, text, options);
    },
    recordRuntimeAccepted: async (sessionId, originalSession, input) => {
      captured.runtime = { sessionId, originalSession, input };
      return fixture.acceptRuntimeInput(sessionId, originalSession, input);
    },
    coordinatorWrap: (base) => ({ execute: (request) => {
      captured.body = request.message.body;
      assert.deepEqual(Object.keys(request.message.body).sort(), ['intent_hash', 'intent_version', 'session_id']);
      assert.equal(Object.hasOwn(request.message.body, 'text'), false);
      assert.equal(Object.hasOwn(request.message.body, 'attachments'), false);
      assert.ok(Buffer.byteLength(JSON.stringify(request.message.body), 'utf8') < 256);
      return base.execute(request);
    } }),
  });
  try {
    const result = await fixture.admission.submit({}, 'session-admission', submittedText, {
      clientMessageId: 'full-configured-prompt', source: 'http', attachments,
    });
    assert.equal(result.response.result.status, 'accepted');
    assert.ok(S.getCommittedRootAdmission(result.admission));
    assert.equal(Buffer.byteLength(normalizedText, 'utf8'), configuredBytes);
    assert.equal(captured.record.text, normalizedText);
    assert.equal(captured.record.sessionId, 'session-admission');
    assert.equal(captured.record.options.source, 'http');
    assert.equal(captured.runtime.input.text, normalizedText);
    assert.equal(captured.runtime.input.source, 'http');
    assert.deepEqual(captured.runtime.input.attachments, attachments);
    assert.equal(captured.runtime.originalSession, fixture.session);
    const committed = S.getCommittedRootAdmission(result.admission);
    const proof = S.rootJobQueries.getAcceptedRootJobText(fixture.db, {
      ...committed.selector, expectedTextBytes: configuredBytes,
    });
    const expectedBuffer = Buffer.from(normalizedText, 'utf8');
    assert.ok(proof);
    assert.equal(proof.metadata.textBytes, configuredBytes);
    assert.equal(proof.metadata.textHash, require('node:crypto').createHash('sha256').update(expectedBuffer).digest('hex'));
    assert.deepEqual(proof.buffer, expectedBuffer);
    assert.deepEqual(Object.keys(captured.body).sort(), ['intent_hash', 'intent_version', 'session_id']);
  } finally { fixture.db.close(); }

  let freshContextCalls = 0;
  const tooLarge = rootDelivery.createRootAdmissionFixture({ freshContext: async (_client, expected, context) => {
    freshContextCalls += 1;
    return { ok: true, namespace: expected || context.namespace, actualInstanceId: context.instanceId };
  } });
  try {
    const rejected = await tooLarge.admission.submit({}, 'session-admission', `${normalizedText}x`, {
      clientMessageId: 'over-configured-limit', source: 'http',
    });
    assert.equal(rejected.response.code, 'prompt_too_large');
    assert.equal(freshContextCalls, 0);
    assert.equal(tooLarge.calls.target, 0);
    assert.equal(tooLarge.calls.record, 0);
    assert.equal(tooLarge.calls.runtime, 0);
    assert.equal(tooLarge.db.prepare('SELECT COUNT(*) AS count FROM ctm_remote_command_receipts').get().count, 0);
  } finally { tooLarge.db.close(); }
});

test('Root delivery runtime requires committed admission and grants an exact text then Enter write capability', async () => {
  const db = new Database(':memory:');
  const replacementDb = new Database(':memory:');
  let currentDb = db;
  const sessionMap = new Map();
  let generation = 1;
  const fixture = rootDelivery.createRootAdmissionFixture({ db, getDb: () => currentDb,
    captureTerminalTarget: (sessionId, session) => {
      session.ptyProcess = { write() {} };
      sessionMap.set(sessionId, session);
      return S.captureRemoteTerminalTarget(sessionId, session, sessionMap, () => generation);
    } });
  let result;
  const configuredBytes = 2 * 1024 * 1024;
  const normalizedPrefix = 'é\u0000\uD800\n';
  const text = normalizedPrefix + 'x'.repeat(configuredBytes - Buffer.byteLength(normalizedPrefix, 'utf8'));
  const effects = { latest: 0, text: 0, preflight: 0, payload: 0, deliver: 0 };
  let firstWrite;
  let deliveryAssertionError;
  let deliveredSubmissionId;
  const runtime = S.createRootDeliveryRuntime({
    coordinator: S.createRemoteCommandCoordinator({
      reserve: (entry) => S.remoteCommandStore.reserveRemoteCommand(db, entry, 30),
      complete: (entry, value) => S.remoteCommandStore.completeRemoteCommand(db, entry, value, 31),
      markUnknown: (entry, reason) => S.remoteCommandStore.markRemoteCommandUnknown(db, entry, reason, 32),
      lookupLegacyPresence: (commandId) => S.remoteCommandQueries.hasLegacyRemoteCommandPresence(db, { commandId }),
    }),
    readLatestDelivery: (selector) => { effects.latest += 1; return S.rootJobQueries.getLatestRootJobDeliveryReceipt(db, selector); },
    readJobText: (selector, expectedTextBytes) => {
      effects.text += 1;
      const proof = S.rootJobQueries.getAcceptedRootJobText(db, { ...selector, expectedTextBytes });
      return proof && { __resultBuffer: proof.buffer, __resultMetadata: proof.metadata };
    },
    preflight: () => { effects.preflight += 1; return null; },
    buildWritePayload: (originalSession, value) => {
      effects.payload += 1;
      assert.equal(originalSession, fixture.session);
      return S.remoteSubmissionObserver.remoteSubmissionWritePayload(value, { bracketedPasteCapable: true });
    },
    deliverTerminal: async ({ permit, sessionId, target, text: deliveredText, submissionId, source, attachments }) => {
      effects.deliver += 1;
      deliveredSubmissionId = submissionId;
      try {
        assert.equal(S.getRootDeliveryPermit(permit).target, target);
        assert.equal(source, 'http');
        assert.deepEqual(attachments, [{ name: 'kept' }]);
        assert.equal(Object.isFrozen(S.getRootDeliveryPermit(permit)), true);
        assert.deepEqual(Object.keys(S.getRootDeliveryPermit(permit)).sort(),
          ['isCurrent', 'parentReceiptId', 'sessionId', 'source', 'target']);
        assert.equal(deliveredText, Buffer.from(text, 'utf8').toString('utf8'));
        const payload = S.remoteSubmissionObserver.remoteSubmissionWritePayload(deliveredText, { bracketedPasteCapable: true });
        firstWrite = S.beginRootDeliveryWrite(permit, payload);
        assert.ok(firstWrite);
        assert.equal(S.isRootDeliveryWriteCurrent(firstWrite, sessionId, fixture.session, payload), true);
        assert.equal(S.beginRootDeliveryWrite(permit, payload), null, 'overlapping writes are refused');
        assert.equal(S.finishRootDeliveryWrite(firstWrite, true), true);
        const enter = S.beginRootDeliveryWrite(permit, '\r');
        assert.ok(enter);
        assert.equal(S.isRootDeliveryWriteCurrent(enter, sessionId, fixture.session, '\r'), true);
        assert.equal(S.finishRootDeliveryWrite(enter, true), true);
      } catch (error) { deliveryAssertionError = error; throw error; }
      return { ok: true, delivery_evidence: { kind: 'forged' } };
    },
  });
  try {
    result = await fixture.admission.submit({}, 'session-admission', text,
      { clientMessageId: 'delivery-runtime', source: 'http', attachments: [{ name: 'kept' }] });
    assert.ok(S.getCommittedRootAdmission(result.admission));
    assert.equal(S.getRootDeliveryPermit(JSON.parse(JSON.stringify({}))), null);
    const beforeCloneDrive = { ...effects };
    const clonedAdmission = JSON.parse(JSON.stringify(result.admission));
    assert.equal((await runtime.drive(clonedAdmission)).code, 'root_job_unavailable');
    assert.deepEqual(effects, beforeCloneDrive, 'a JSON-cloned genuine empty marker reaches no callbacks');
    const driven = await runtime.drive(result.admission);
    assert.equal(deliveryAssertionError, undefined, deliveryAssertionError?.message);
    assert.equal(deliveredSubmissionId, S.getCommittedRootAdmission(result.admission).metadata.receiptId);
    assert.equal(driven.ok, true, JSON.stringify(driven));
    assert.equal(effects.latest, 1);
    assert.equal(effects.text, 1);
    assert.equal(effects.preflight, 1);
    assert.equal(effects.payload, 1);
    assert.equal(effects.deliver, 1);
    assert.equal(Object.hasOwn(driven.result || {}, 'delivery_evidence'), false);
    assert.equal(S.isRootDeliveryWriteCurrent(firstWrite, 'wrong-session', fixture.session,
      S.getRootDeliveryPermit({})?.payload), false);
    assert.equal(S.finishRootDeliveryWrite(firstWrite, true), false, 'finished text writes cannot be finalized twice');
  } finally { db.close(); replacementDb.close(); }
});

test('Root delivery preflight emits only the five exact no-effect certificates and never builds or delivers', async () => {
  const db = new Database(':memory:');
  const fixture = rootDelivery.createRootAdmissionFixture({ db });
  const blockers = ['session_not_live', 'session_input_in_flight', 'session_resume_not_ready',
    'session_waiting_for_approval', 'command_deferred_until_idle'];
  const seen = [];
  let runtime;
  try {
    const accepted = await fixture.admission.submit({}, 'session-admission', 'blocked text',
      { clientMessageId: 'delivery-blockers', source: 'http' });
    runtime = S.createRootDeliveryRuntime({
      coordinator: S.createRemoteCommandCoordinator({
        reserve: (entry) => S.remoteCommandStore.reserveRemoteCommand(db, entry, 40),
        complete: (entry, value) => S.remoteCommandStore.completeRemoteCommand(db, entry, value, 41),
        markUnknown: (entry, reason) => S.remoteCommandStore.markRemoteCommandUnknown(db, entry, reason, 42),
        lookupLegacyPresence: (commandId) => S.remoteCommandQueries.hasLegacyRemoteCommandPresence(db, { commandId }),
      }),
      readLatestDelivery: (selector) => S.rootJobQueries.getLatestRootJobDeliveryReceipt(db, selector),
      readJobText: (selector, expectedTextBytes) => {
        const proof = S.rootJobQueries.getAcceptedRootJobText(db, { ...selector, expectedTextBytes });
        return proof && { __resultBuffer: proof.buffer, __resultMetadata: proof.metadata };
      },
      preflight: (_sessionId, _session, _text) => ({ ok: false, error: blockers[seen.length] }),
      buildWritePayload: () => { assert.fail('preflight denial cannot build a payload'); },
      deliverTerminal: () => { assert.fail('preflight denial cannot deliver'); },
    });
    for (const blocker of blockers) {
      await runtime.drive(accepted.admission);
      const row = db.prepare(`SELECT command_id FROM ctm_remote_command_receipts
        WHERE command_id LIKE ? ORDER BY command_id DESC LIMIT 1`).get(`${S.getCommittedRootAdmission(accepted.admission).metadata.receiptId}:delivery:%`);
      const receipt = S.remoteCommandStore.getRemoteCommandReceipt(db, {
        namespaceHash: S.getCommittedRootAdmission(accepted.admission).selector.namespaceHash,
        commandId: row.command_id,
      });
      assert.equal(receipt.state, 'completed');
      const evidence = receipt.result.result.delivery_evidence;
      assert.equal(evidence.blocker, blocker);
      assert.equal(evidence.delivery_sequence, seen.length + 1);
      assert.equal(receipt.result.result.retryable,
        ['session_input_in_flight', 'session_resume_not_ready', 'command_deferred_until_idle'].includes(blocker));
      seen.push(blocker);
    }
    assert.deepEqual(seen, blockers);
  } finally { db.close(); }
});

test('Root delivery runtime rejects forged admissions before any callback', async () => {
  const calls = { coordinator: 0, latest: 0, text: 0, preflight: 0, payload: 0, deliver: 0 };
  const runtime = S.createRootDeliveryRuntime({
    coordinator: { execute: () => { calls.coordinator += 1; } },
    readLatestDelivery: () => { calls.latest += 1; },
    readJobText: () => { calls.text += 1; },
    preflight: () => { calls.preflight += 1; },
    buildWritePayload: () => { calls.payload += 1; },
    deliverTerminal: () => { calls.deliver += 1; },
  });
  for (const handle of [null, {}, Object.freeze({}), JSON.parse(JSON.stringify({ admission: 'fake' }))]) {
    const result = await runtime.drive(handle);
    assert.equal(result.code, 'root_job_unavailable');
  }
  assert.deepEqual(calls, { coordinator: 0, latest: 0, text: 0, preflight: 0, payload: 0, deliver: 0 });
});

test('Root delivery runtime accepts only literal null or one finite blocker from synchronous preflight', async () => {
  const malformed = [
    {}, false, undefined, 0, '', 'session_not_live', { code: 'session_not_live' },
    { ok: true, error: 'session_not_live' }, { ok: false, error: 'generic_error' }, Promise.resolve(null),
    new Error('throw'),
  ];
  for (const value of malformed) {
    const db = new Database(':memory:');
    const fixture = rootDelivery.createRootAdmissionFixture({ db });
    let builds = 0;
    let deliveries = 0;
    try {
      const accepted = await fixture.admission.submit({}, 'session-admission', 'malformed preflight',
        { clientMessageId: 'malformed-preflight', source: 'http' });
      const runtime = S.createRootDeliveryRuntime({
        coordinator: S.createRemoteCommandCoordinator({
          reserve: (entry) => S.remoteCommandStore.reserveRemoteCommand(db, entry, 60),
          complete: (entry, outcome) => S.remoteCommandStore.completeRemoteCommand(db, entry, outcome, 61),
          markUnknown: (entry, reason) => S.remoteCommandStore.markRemoteCommandUnknown(db, entry, reason, 62),
          lookupLegacyPresence: (commandId) => S.remoteCommandQueries.hasLegacyRemoteCommandPresence(db, { commandId }),
        }),
        readLatestDelivery: (selector) => S.rootJobQueries.getLatestRootJobDeliveryReceipt(db, selector),
        readJobText: (selector, expectedTextBytes) => {
          const proof = S.rootJobQueries.getAcceptedRootJobText(db, { ...selector, expectedTextBytes });
          return proof && { __resultBuffer: proof.buffer, __resultMetadata: proof.metadata };
        },
        preflight: () => { if (value instanceof Error) throw value; return value; },
        buildWritePayload: () => { builds += 1; return 'payload'; },
        deliverTerminal: () => { deliveries += 1; return { ok: true }; },
      });
      await runtime.drive(accepted.admission);
      const committed = S.getCommittedRootAdmission(accepted.admission);
      const snapshot = S.rootJobQueries.getLatestRootJobDeliveryReceipt(db, committed.selector);
      assert.equal(builds, 0, `build must not run for ${String(value)}`);
      assert.equal(deliveries, 0, `delivery must not run for ${String(value)}`);
      assert.equal(snapshot.latest.state, 'completed');
      assert.equal(Object.hasOwn(snapshot.latest.result?.result || {}, 'delivery_evidence'), false,
        `malformed preflight cannot certify no effect: ${String(value)}`);
    } finally { db.close(); }
  }
});

test('Root delivery consumes rejected async contract violations from preflight and payload construction', async () => {
  for (const phase of ['preflight', 'payload']) {
    const db = new Database(':memory:');
    let builds = 0;
    let deliveries = 0;
    const harness = rootDelivery.createRealRootDeliveryHarness(db, {
      preflight: () => phase === 'preflight' ? Promise.reject(new Error('private preflight rejection')) : null,
      buildWritePayload: () => { builds += 1; return Promise.reject(new Error('private payload rejection')); },
      deliverTerminal: () => { deliveries += 1; return { ok: true }; },
    });
    try {
      const accepted = await harness.fixture.admission.submit({}, 'session-admission', 'rejected contract',
        { clientMessageId: `rejected-${phase}`, source: 'http' });
      await harness.runtime.drive(accepted.admission);
      const latest = S.rootJobQueries.getLatestRootJobDeliveryReceipt(db,
        S.getCommittedRootAdmission(accepted.admission).selector).latest;
      assert.equal(latest.state, 'completed');
      assert.equal(Object.hasOwn(latest.result?.result || {}, 'delivery_evidence'), false);
      assert.equal(builds, phase === 'preflight' ? 0 : 1);
      assert.equal(deliveries, 0);
    } finally { db.close(); }
  }
});

test('Root delivery can certify session_not_live for the originally captured session without a PTY', async () => {
  const db = new Database(':memory:');
  const sessions = new Map();
  let originalSession;
  let preflightSession;
  const fixture = rootDelivery.createRootAdmissionFixture({ db, captureTerminalTarget: (sessionId, session) => {
    originalSession = session;
    session.ptyProcess = null;
    sessions.set(sessionId, session);
    return S.captureRemoteTerminalTarget(sessionId, session, sessions, () => 1);
  } });
  try {
    const accepted = await fixture.admission.submit({}, 'session-admission', 'no PTY',
      { clientMessageId: 'missing-pty', source: 'http' });
    const runtime = S.createRootDeliveryRuntime({
      coordinator: S.createRemoteCommandCoordinator({
        reserve: (entry) => S.remoteCommandStore.reserveRemoteCommand(db, entry, 70),
        complete: (entry, outcome) => S.remoteCommandStore.completeRemoteCommand(db, entry, outcome, 71),
        markUnknown: (entry, reason) => S.remoteCommandStore.markRemoteCommandUnknown(db, entry, reason, 72),
        lookupLegacyPresence: (commandId) => S.remoteCommandQueries.hasLegacyRemoteCommandPresence(db, { commandId }),
      }),
      readLatestDelivery: (selector) => S.rootJobQueries.getLatestRootJobDeliveryReceipt(db, selector),
      readJobText: (selector, expectedTextBytes) => {
        const proof = S.rootJobQueries.getAcceptedRootJobText(db, { ...selector, expectedTextBytes });
        return proof && { __resultBuffer: proof.buffer, __resultMetadata: proof.metadata };
      },
      preflight: (_sessionId, session) => { preflightSession = session; return { ok: false, error: 'session_not_live' }; },
      buildWritePayload: () => { assert.fail('missing PTY preflight cannot build'); },
      deliverTerminal: () => { assert.fail('missing PTY preflight cannot deliver'); },
    });
    await runtime.drive(accepted.admission);
    const committed = S.getCommittedRootAdmission(accepted.admission);
    const snapshot = S.rootJobQueries.getLatestRootJobDeliveryReceipt(db, committed.selector);
    assert.equal(preflightSession, originalSession);
    assert.equal(snapshot.latest.state, 'completed');
    assert.equal(snapshot.latest.result.result.delivery_evidence.blocker, 'session_not_live');
  } finally { db.close(); }
});

test('Root delivery retires the original A target after null preflight observes A replaced by B', async () => {
  const db = new Database(':memory:');
  const sessions = new Map();
  let originalSession;
  let preflightSession;
  let builds = 0;
  let deliveries = 0;
  const fixture = rootDelivery.createRootAdmissionFixture({ db, captureTerminalTarget: (sessionId, session) => {
    originalSession = session;
    session.ptyProcess = { write() {} };
    sessions.set(sessionId, session);
    return S.captureRemoteTerminalTarget(sessionId, session, sessions, () => 1);
  } });
  try {
    const accepted = await fixture.admission.submit({}, 'session-admission', 'replace target',
      { clientMessageId: 'replace-target', source: 'http' });
    const replacement = { type: 'claude', ptyProcess: { write() {} } };
    const runtime = S.createRootDeliveryRuntime({
      coordinator: S.createRemoteCommandCoordinator({
        reserve: (entry) => S.remoteCommandStore.reserveRemoteCommand(db, entry, 80),
        complete: (entry, outcome) => S.remoteCommandStore.completeRemoteCommand(db, entry, outcome, 81),
        markUnknown: (entry, reason) => S.remoteCommandStore.markRemoteCommandUnknown(db, entry, reason, 82),
        lookupLegacyPresence: (commandId) => S.remoteCommandQueries.hasLegacyRemoteCommandPresence(db, { commandId }),
      }),
      readLatestDelivery: (selector) => S.rootJobQueries.getLatestRootJobDeliveryReceipt(db, selector),
      readJobText: (selector, expectedTextBytes) => {
        const proof = S.rootJobQueries.getAcceptedRootJobText(db, { ...selector, expectedTextBytes });
        return proof && { __resultBuffer: proof.buffer, __resultMetadata: proof.metadata };
      },
      preflight: (_sessionId, session) => { preflightSession = session; sessions.set('session-admission', replacement); return null; },
      buildWritePayload: () => { builds += 1; return 'payload'; },
      deliverTerminal: () => { deliveries += 1; return { ok: true }; },
    });
    const outcome = await runtime.drive(accepted.admission);
    assert.equal(preflightSession, originalSession);
    assert.equal(outcome.result?.error || outcome.error, 'terminal_target_replaced');
    assert.equal(builds, 0);
    assert.equal(deliveries, 0);
    const committed = S.getCommittedRootAdmission(accepted.admission);
    const snapshot = S.rootJobQueries.getLatestRootJobDeliveryReceipt(db, committed.selector);
    assert.equal(snapshot.latest.result.result.delivery_evidence, undefined);
  } finally { db.close(); }
});

test('Concurrent equal Root delivery drives share the reserved child and deliver once', async () => {
  const db = new Database(':memory:');
  const fixture = rootDelivery.createRootAdmissionFixture({ db });
  const entered = rootDelivery.deferred();
  const release = rootDelivery.deferred();
  let deliveries = 0;
  let accepted;
  const coordinator = S.createRemoteCommandCoordinator({
    reserve: (entry) => S.remoteCommandStore.reserveRemoteCommand(db, entry, 50),
    complete: (entry, value) => S.remoteCommandStore.completeRemoteCommand(db, entry, value, 51),
    markUnknown: (entry, reason) => S.remoteCommandStore.markRemoteCommandUnknown(db, entry, reason, 52),
    lookupLegacyPresence: (commandId) => S.remoteCommandQueries.hasLegacyRemoteCommandPresence(db, { commandId }),
  });
  const runtime = S.createRootDeliveryRuntime({ coordinator,
    readLatestDelivery: (selector) => S.rootJobQueries.getLatestRootJobDeliveryReceipt(db, selector),
    readJobText: (selector, expectedTextBytes) => {
      const proof = S.rootJobQueries.getAcceptedRootJobText(db, { ...selector, expectedTextBytes });
      return proof && { __resultBuffer: proof.buffer, __resultMetadata: proof.metadata };
    },
    preflight: () => null,
    buildWritePayload: (_session, text) => text,
    deliverTerminal: async () => { deliveries += 1; entered.resolve(); await release.promise; return { ok: true }; },
  });
  try {
    accepted = await fixture.admission.submit({}, 'session-admission', 'parallel text',
      { clientMessageId: 'parallel-delivery', source: 'http' });
    const first = runtime.drive(accepted.admission);
    const second = runtime.drive(accepted.admission);
    await entered.promise;
    release.resolve();
    const results = await Promise.all([first, second]);
    assert.equal(deliveries, 1);
    assert.ok(results.every((value) => value && typeof value === 'object'));
    const parent = S.getCommittedRootAdmission(accepted.admission).metadata;
    const snapshot = S.rootJobQueries.getLatestRootJobDeliveryReceipt(db, S.getCommittedRootAdmission(accepted.admission).selector);
    assert.equal(snapshot.latest.commandId,
      `${parent.receiptId}:delivery:0000000000000001`);
    assert.equal(snapshot.latest.state, 'completed');
  } finally { release.resolve(); db.close(); }
});

test('Root delivery selector requires exact persisted preflight no-effect evidence for every next sequence', () => {
  const initial = rootDelivery.rootDeliverySnapshot();
  for (const [sequence, blocker] of [[1, 'session_input_in_flight'], [9, 'session_resume_not_ready'], [10, 'command_deferred_until_idle']]) {
    const snapshot = rootDelivery.rootDeliverySnapshot({ latest: rootDelivery.rootDeliveryCertificate(initial, sequence, { blocker }) });
    const result = S.selectRootDeliveryAttempt(snapshot);
    assert.equal(result.ok, true, `sequence ${sequence}`);
    assert.equal(result.sequence, sequence + 1);
    assert.equal(result.commandId, `${initial.parent.receiptId}:delivery:${String(sequence + 1).padStart(16, '0')}`);
  }
  const latest = rootDelivery.rootDeliveryCertificate(initial, 1);
  for (const bad of [
    { ...latest, claimNonce: '' }, { ...latest, state: 'reserved' }, { ...latest, state: 'unknown' },
    { ...latest, action: 'wrong' }, { ...latest, namespaceHash: 'f'.repeat(64) },
    { ...latest, instanceId: 'wrong' }, { ...latest, sessionId: 'wrong' }, { ...latest, payloadHash: 'f'.repeat(64) },
    { ...latest, commandId: 'wrong' }, { ...latest, receiptId: 'wrong' },
    { ...latest, result: { ok: true, type: S.ROOT_DELIVERY_ACTION, result: { ok: false,
      error: 'session_input_in_flight', delivery_evidence: latest.result.result.delivery_evidence } } },
    { ...latest, result: { ok: false, type: 'wrong', result: latest.result.result } },
    { ...latest, result: { ok: false, type: S.ROOT_DELIVERY_ACTION, result: { ...latest.result.result, ok: true } } },
    { ...latest, result: { ok: false, type: S.ROOT_DELIVERY_ACTION, result: { ok: false, error: 'terminal_input_refused' } } },
    { ...latest, result: { ok: false, type: S.ROOT_DELIVERY_ACTION, result: { ok: false, error: 'enter_failed' } } },
    { ...latest, result: { ok: true, type: S.ROOT_DELIVERY_ACTION, result: { ok: true } } },
  ]) {
    assert.equal(S.selectRootDeliveryAttempt(rootDelivery.rootDeliverySnapshot({ latest: bad })).code, 'remote_command_unresolved');
  }
  for (const key of ['version', 'kind', 'parent_receipt_id', 'intent_hash', 'text_hash', 'session_id', 'delivery_sequence', 'blocker']) {
    const wrong = rootDelivery.rootDeliveryCertificate(initial, 1, { [key]: 'wrong' });
    if (key === 'blocker') wrong.result.result.error = 'session_not_live';
    assert.equal(S.selectRootDeliveryAttempt(rootDelivery.rootDeliverySnapshot({ latest: wrong })).code, 'remote_command_unresolved', key);
  }
  for (const blocker of ['session_not_live', 'session_input_in_flight', 'session_resume_not_ready',
    'session_waiting_for_approval', 'command_deferred_until_idle']) {
    const bad = rootDelivery.rootDeliveryCertificate(initial, 1, { blocker });
    assert.equal(S.selectRootDeliveryAttempt(rootDelivery.rootDeliverySnapshot({ latest: bad })).sequence, 2, blocker);
  }
  const generic = rootDelivery.rootDeliveryCertificate(initial, 1, { blocker: 'generic_refusal' });
  assert.equal(S.selectRootDeliveryAttempt(rootDelivery.rootDeliverySnapshot({ latest: generic })).code, 'remote_command_unresolved');
});

test('Root delivery manual and automatic selection enforce separate caps, age, and user-action blockers', () => {
  const now = 1_800_000;
  const initial = rootDelivery.rootDeliverySnapshot({ parent: { createdAt: now, attempts: 4 } });
  const certificate = rootDelivery.rootDeliveryCertificate(initial, 4, { blocker: 'command_deferred_until_idle' });
  const latest = rootDelivery.rootDeliverySnapshot({ parent: { createdAt: now, attempts: 4 }, latest: certificate });
  assert.equal(S.selectRootDeliveryAttempt(latest, { automatic: true, nowMs: now }).sequence, 5);
  assert.equal(S.selectRootDeliveryAttempt(latest, { automatic: true, nowMs: now - 1 }).code, 'root_job_unavailable');
  assert.equal(S.selectRootDeliveryAttempt(latest, { automatic: true, nowMs: now + 30 * 60 * 1000 }).sequence, 5);
  assert.equal(S.selectRootDeliveryAttempt(latest, { automatic: true, nowMs: now + 30 * 60 * 1000 + 1 }).code, 'autosend_age_exceeded');
  assert.equal(S.selectRootDeliveryAttempt(rootDelivery.rootDeliverySnapshot({ parent: { attempts: 5 } }), { automatic: true, nowMs: now }).code, 'autosend_attempts_exhausted');
  for (const badNow of [Number.NaN, Number.POSITIVE_INFINITY, now + 0.5]) {
    assert.equal(S.selectRootDeliveryAttempt(rootDelivery.rootDeliverySnapshot(), { automatic: true, nowMs: badNow }).code, 'root_job_unavailable');
  }
  for (const blocker of ['session_input_in_flight', 'session_resume_not_ready', 'command_deferred_until_idle']) {
    const automatic = rootDelivery.rootDeliverySnapshot({ latest: rootDelivery.rootDeliveryCertificate(rootDelivery.rootDeliverySnapshot(), 1, { blocker }) });
    assert.equal(S.selectRootDeliveryAttempt(automatic, { automatic: true, nowMs: now }).sequence, 2, blocker);
  }
  assert.equal(S.selectRootDeliveryAttempt(rootDelivery.rootDeliverySnapshot({ latest: rootDelivery.rootDeliveryCertificate(initial, Number.MAX_SAFE_INTEGER) })).code,
    'root_delivery_sequence_exhausted');
  for (const blocker of ['session_not_live', 'session_waiting_for_approval']) {
    const auto = rootDelivery.rootDeliverySnapshot({ latest: rootDelivery.rootDeliveryCertificate(initial, 1, { blocker }) });
    assert.equal(S.selectRootDeliveryAttempt(auto, { automatic: true, nowMs: now }).code, 'root_delivery_user_action_required');
    assert.equal(S.selectRootDeliveryAttempt(auto).sequence, 2);
  }
  assert.equal(S.selectRootDeliveryAttempt(rootDelivery.rootDeliverySnapshot({ latest: rootDelivery.rootDeliveryCertificate(initial, 4) }), { automatic: true, nowMs: now }).sequence, 5);
  assert.equal(S.selectRootDeliveryAttempt(rootDelivery.rootDeliverySnapshot({ latest: rootDelivery.rootDeliveryCertificate(initial, 5) }), { automatic: true, nowMs: now }).code,
    'autosend_attempts_exhausted', 'automatic sequence six is above the inclusive five-attempt cap');
  assert.equal(S.selectRootDeliveryAttempt(rootDelivery.rootDeliverySnapshot({ latest: rootDelivery.rootDeliveryCertificate(initial, 5) })).sequence, 6);
  assert.equal(S.selectRootDeliveryAttempt(rootDelivery.rootDeliverySnapshot({ latest: rootDelivery.rootDeliveryCertificate(initial, 9) })).sequence, 10);
  assert.equal(S.selectRootDeliveryAttempt(rootDelivery.rootDeliverySnapshot({ latest: rootDelivery.rootDeliveryCertificate(initial, 10) })).sequence, 11);
  const nearMaximum = S.selectRootDeliveryAttempt(rootDelivery.rootDeliverySnapshot({ latest: rootDelivery.rootDeliveryCertificate(initial, Number.MAX_SAFE_INTEGER - 1) }));
  assert.equal(nearMaximum.ok, true);
  assert.equal(nearMaximum.sequence, Number.MAX_SAFE_INTEGER);
  assert.equal(S.selectRootDeliveryAttempt(rootDelivery.rootDeliverySnapshot({ latest: rootDelivery.rootDeliveryCertificate(initial, Number.MAX_SAFE_INTEGER) })).code,
    'root_delivery_sequence_exhausted');
});
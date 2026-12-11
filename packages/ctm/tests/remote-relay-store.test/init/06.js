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



test('Root delivery invokes the actual terminal sender through its genuine permit and original lifetime', async (t) => {
  const originalGetInstance = S.instanceIdentityAccess.getCachedInstanceId;
  t.after(() => { S.instanceIdentityAccess.getCachedInstanceId = originalGetInstance; });
  const serverSource = require('../../helpers/source-slice').readLogicalSource('packages/ctm/server.js')
    + '\n' + require('../../helpers/source-slice').readLogicalSource(require('node:path').resolve(path.join(S.__dirname, '..', 'lib', 'api', 'remote-sessions.js'))); // shard S1
  const senderSource = S.extractFunctionSource(serverSource, '_sendRemoteTerminalSubmission', { kind: 'function' }).text;
  const generationSource = S.extractFunctionSource(serverSource, '_terminalProcessGeneration', { kind: 'function' }).text;
  const db = new Database(':memory:');
  const instanceId = 'admission-instance';
  S.instanceIdentityAccess.getCachedInstanceId = () => instanceId;
  const sessions = new Map();
  const writeEvidence = [];
  const statuses = [];
  let scheduled = null;
  let capturedLifetime = null;
  const context = {
    _ownerRecovery: { assertAdmission() {} },
    console, Promise, Date, Array, Number, String, JSON,
    remoteTerminalTarget: S.remoteTerminalTarget, rootDeliveryRuntime: S.rootDeliveryRuntime, remoteRelayStore: S.remoteRelayStore, promptSubmissionContract: S.promptSubmissionContract,
    stripAnsi: S.remoteSubmissionObserver.stripAnsi,
    _instanceIdentityAccess: S.instanceIdentityAccess,
    REMOTE_TERMINAL_SUBMIT_DELAY_MS: 0, REMOTE_TERMINAL_SUBMIT_SETTLE_MAX_MS: 0,
    REMOTE_TERMINAL_SUBMIT_SETTLE_QUIET_MS: 0,
    dbModule: { getDb: () => db }, sessions,
    _runtimeInputBaseForSession: () => ({}), _recordRuntimeInputAcceptedForSession() {},
    _recordRuntimeInputResultForSession() {}, _runtimeInputFailureResultForError: error => error,
    _createRemoteSubmissionRecord: async () => null,
    _storeRemoteSubmissionStatus: (sessionId, messageId, status, details, lifetime) => {
      statuses.push({ sessionId, messageId, status, details, lifetime });
      return Promise.resolve(null);
    },
    _markQueueAutosendDirty() {}, recordSessionDiagnostic() {}, telemetry: { track() {} },
    _remoteTerminalSubmissionBlocker: () => null,
    _snapshotOutputMarker: () => 'marker',
    _getHeadlessViewportRead: async () => ({ ok: true, text: '' }),
    _remoteTerminalSubmissionText: value => String(value || ''),
    _remoteTerminalSubmissionWritePayload: (_session, data) => data,
    _providerActivelyGenerating: () => false, _isLiveTerminalSession: () => true,
    _waitForTerminalRenderSettle: async () => {},
    _scheduleRemoteSubmissionObservation: observerContext => { scheduled = observerContext; },
    handleInput: async (_req, message, options = {}) => {
      writeEvidence.push({ payload: message.data,
        current: S.rootDeliveryRuntime.isRootDeliveryWriteCurrent(options.rootWritePermit,
          message.id, sessions.get(message.id), message.data) });
      return { durableInputPhase: 'posted' };
    },
  };
  context.rootTerminalInputGateway = S.createRootTerminalInputGateway({
    getSession: id => sessions.get(id), remoteTerminalTarget: S.remoteTerminalTarget, handleInput: context.handleInput,
    isLiveTerminalSession: () => true, decideRawTerminalInput: () => ({ ok: true }),
    isSecondaryViewer: () => false, sessionOwnerDecision: () => ({ ok: true }),
    emitOwnerMismatchDiagnostic() {}, isSubscribed: () => true,
  });
  context._deps = context; // shard S1: moved bodies read their server.js deps as `_deps.<name>`
  vm.createContext(context);
  vm.runInContext(`${generationSource}\n${senderSource}\nthis.sendRoot = _sendRemoteTerminalSubmission;`, context);
  const fixture = rootDelivery.createRootAdmissionFixture({ db, getDb: () => db, getInstanceId: () => instanceId,
    captureTerminalTarget: (sessionId, session) => {
      session.ptyProcess = { write() {} };
      sessions.set(sessionId, session);
      return S.captureRemoteTerminalTarget(sessionId, session, sessions, () => 1);
    } });
  const harness = rootDelivery.createRealRootDeliveryHarness(db, { admissionFixture: fixture,
    deliverTerminal: async delivery => {
      const result = await context.sendRoot({ ctmAuth: { source: 'untrusted-test-auth' } }, delivery.sessionId,
        delivery.text, {
          rootDeliveryPermit: delivery.permit,
          messageId: delivery.submissionId,
          messageType: 'web.submit_prompt',
          source: delivery.source,
          runtimeInputPreRecorded: true,
          remoteSubmissionPreRecorded: true,
          confirmDelivery: true,
        });
      capturedLifetime = S.rootDeliveryRuntime.getRootDeliveryJobLifetime(delivery.permit);
      return result;
    } });
  try {
    const accepted = await fixture.admission.submit({}, 'session-admission', 'actual sender prompt',
      { clientMessageId: 'actual-root-sender', source: 'http' });
    const outcome = await harness.runtime.drive(accepted.admission);
    assert.equal(outcome.ok, true, 'genuine admission+driver accepted the actual sender result');
    assert.deepEqual(writeEvidence, [
      { payload: 'actual sender prompt', current: true },
      { payload: '\r', current: true },
    ], 'text and Enter crossed the real permit-guarded input gateway');
    assert.equal(capturedLifetime?.isCurrent(), true, 'driver retirement preserves read-only lifetime');
    assert.equal(scheduled?.rootJobLifetime, capturedLifetime, 'observer receives the lifetime out of band');
    assert.equal(scheduled?.auth, null, 'request auth is not carried as canonical observer authority');
    assert.ok(statuses.length > 0);
    assert.equal(statuses.every(status => status.lifetime === capturedLifetime), true,
      'each status write receives the genuine read-only lifetime');
  } finally { db.close(); }
});

test('Root job lifetime permanently retires after original instance, session, or PTY replacement', async () => {
  for (const replacement of ['instance', 'session', 'pty']) {
    const db = new Database(':memory:');
    let currentInstance = 'admission-instance';
    let permit;
    const sessions = new Map();
    const fixture = rootDelivery.createRootAdmissionFixture({ db, getDb: () => db, getInstanceId: () => currentInstance,
      captureTerminalTarget: (sessionId, session) => {
        session.ptyProcess = { write() {} };
        sessions.set(sessionId, session);
        return S.captureRemoteTerminalTarget(sessionId, session, sessions, () => 1);
      } });
    const harness = rootDelivery.createRealRootDeliveryHarness(db, { admissionFixture: fixture,
      deliverTerminal: async ({ permit: actualPermit }) => { permit = actualPermit; return { ok: true }; } });
    try {
      const accepted = await fixture.admission.submit({}, 'session-admission', `replacement ${replacement}`,
        { clientMessageId: `lifetime-${replacement}`, source: 'http' });
      const outcome = await harness.runtime.drive(accepted.admission);
      assert.equal(outcome.ok, true, `${replacement}: genuine driver completed`);
      const lifetime = S.getRootDeliveryJobLifetime(permit);
      assert.ok(lifetime?.isCurrent(), `${replacement}: genuine lifetime is initially current`);
      if (replacement === 'instance') currentInstance = 'replacement-instance';
      else if (replacement === 'session') sessions.set('session-admission', { ...fixture.session, ptyProcess: fixture.session.ptyProcess });
      else fixture.session.ptyProcess = { write() {} };
      assert.equal(lifetime.isCurrent(), false, `${replacement}: original target identity loss retires lifetime`);
      currentInstance = 'admission-instance';
      sessions.set('session-admission', fixture.session);
      assert.equal(lifetime.isCurrent(), false, `${replacement}: restoring the original cannot revive lifetime`);
    } finally { db.close(); }
  }
});

test('canonical Root observation uses a genuine lifetime for confirmation and never retries Enter', async (t) => {
  const originalGetInstance = S.instanceIdentityAccess.getCachedInstanceId;
  t.after(() => { S.instanceIdentityAccess.getCachedInstanceId = originalGetInstance; });
  const db = new Database(':memory:');
  const instanceId = 'admission-instance';
  S.instanceIdentityAccess.getCachedInstanceId = () => instanceId;
  let permit;
  const harness = rootDelivery.createRealRootDeliveryHarness(db, {
    deliverTerminal: async ({ permit: actualPermit }) => { permit = actualPermit; return { ok: true }; },
  });
  const accepted = await harness.fixture.admission.submit({}, 'session-admission', 'canonical lifetime prompt',
    { clientMessageId: 'canonical-observer-lifetime', source: 'http' });
  const driven = await harness.runtime.drive(accepted.admission);
  assert.equal(driven.ok, true);
  const lifetime = S.getRootDeliveryJobLifetime(permit);
  assert.ok(lifetime?.isCurrent());
  const receiptId = lifetime.parentReceiptId;
  const helperSource = S.extractFunctionSource(require('../../helpers/source-slice').readLogicalSource('packages/ctm/server.js') + '\n' + require('../../helpers/source-slice').readLogicalSource(require('node:path').resolve(path.join(S.__dirname, '..', 'lib', 'api', 'remote-sessions.js'))),
    '_remoteSubmissionObservationCurrent', { kind: 'function' }).text;
  const observerSource = S.extractFunctionSource(require('../../helpers/source-slice').readLogicalSource('packages/ctm/server.js') + '\n' + require('../../helpers/source-slice').readLogicalSource(require('node:path').resolve(path.join(S.__dirname, '..', 'lib', 'api', 'remote-sessions.js'))),
    '_observeRemoteSubmission', { kind: 'function' }).text;
  let durable = true;
  let inputCount = 0;
  let readCount = 0;
  let rowOverride = null;
  const statuses = [];
  const diagnostics = [];
  const context = {
    console, Promise, Date, Array, Number, String, JSON,
    rootDeliveryRuntime: S.rootDeliveryRuntime, _instanceIdentityAccess: S.instanceIdentityAccess,
    dbModule: { getDb: () => db }, sessions: new Map([[lifetime.sessionId, lifetime.session]]),
    remoteSubmissionObserver: S.remoteSubmissionObserver, submissionAck: S.submissionAck,
    REMOTE_SUBMISSION_FINAL_STATUSES: new Set(['blocked', 'failed', 'needs_attention', 'accepted_by_terminal',
      'durable_user_message_seen', 'response_started', 'queued_by_agent']),
    REMOTE_SUBMISSION_OBSERVE_DELAYS_MS: S.submissionAck.REMOTE_SUBMISSION_OBSERVE_DELAYS_MS,
    REMOTE_TERMINAL_ENTER_RETRY_MIN_ELAPSED_MS: 1000,
    _isWebPromptSubmission: row => row?.message_type === 'web.submit_prompt',
    _isLiveTerminalSession: () => true,
    _readPromptSubmissionByMessageId: async id => {
      readCount += 1;
      return rowOverride || { message_id: id, session_id: lifetime.sessionId, message_type: 'web.submit_prompt', status: 'observing' };
    },
    _remoteSubmissionDurablePromptMatch: async () => durable
      ? ({ matched: true, evidenceSource: 'message-index' }) : ({ matched: false }),
    _getHeadlessRows: async () => [{ text: '❯ canonical lifetime prompt' }],
    _snapshotOutputMarker: () => 'same-marker',
    _storeRemoteSubmissionStatus: (...args) => { statuses.push(args); },
    _scheduleRemoteSubmissionObservation: () => diagnostics.push('rescheduled'),
    recordSessionDiagnostic: (...args) => diagnostics.push(args),
    handleInput: () => { inputCount += 1; },
  };
  context._deps = context; // shard S1: moved bodies read their server.js deps as `_deps.<name>`
  vm.createContext(context);
  vm.runInContext(`${helperSource}\n${observerSource}\nthis.observe = _observeRemoteSubmission;`, context);
  const observe = context.observe;
  const base = { sessionId: lifetime.sessionId, messageId: receiptId, text: 'canonical lifetime prompt',
    beforeMarker: 'same-marker', beforeEnterMarker: 'same-marker', startedAt: Date.now() - 5000,
    rootJobLifetime: lifetime, submittedWhileGenerating: true };
  try {
    await observe({ ...base, rootJobLifetime: null }, 0);
    assert.equal(readCount, 0, 'private Root row without the genuine lifetime is not observed');
    assert.deepEqual(statuses, []);
    await observe(base, 0);
    assert.equal(statuses[0]?.[2], 'durable_user_message_seen');
    assert.equal(statuses[0]?.[4], lifetime, 'canonical status update carries the original read-only lifetime');
    statuses.length = 0;
    rowOverride = { message_id: 'different-private-id', session_id: lifetime.sessionId,
      message_type: 'web.submit_prompt', status: 'observing' };
    await observe(base, 1);
    assert.deepEqual(statuses, [], 'a row read for another private identity is not treated as this job');
    rowOverride = null;
    durable = false;
    statuses.length = 0;
    await observe(base, 1);
    assert.equal(inputCount, 0, 'visible canonical composer never triggers a physical Enter retry');
    assert.equal(statuses.some(args => args[2] === 'needs_attention'), true,
      'visible composer remains an observation result, without a write');
    assert.equal(statuses.every(args => args[4] === lifetime), true);
  } finally { db.close(); }
});

test('canonical observer fences held row, durable, and viewport reads after original identity loss', async (t) => {
  const originalGetInstance = S.instanceIdentityAccess.getCachedInstanceId;
  t.after(() => { S.instanceIdentityAccess.getCachedInstanceId = originalGetInstance; });
  const db = new Database(':memory:');
  const replacementDb = new Database(':memory:');
  let currentDb = db;
  let currentInstance = 'admission-instance';
  S.instanceIdentityAccess.getCachedInstanceId = () => currentInstance;
  const sessions = new Map();
  let activePermit;
  let activeLifetime;
  const fixture = rootDelivery.createRootAdmissionFixture({ db, getDb: () => currentDb, getInstanceId: () => currentInstance,
    captureTerminalTarget: (sessionId, session) => {
      session.ptyProcess = { write() {} };
      sessions.set(sessionId, session);
      return S.captureRemoteTerminalTarget(sessionId, session, sessions, () => 1);
    } });
  const harness = rootDelivery.createRealRootDeliveryHarness(db, { admissionFixture: fixture,
    deliverTerminal: async ({ permit }) => { activePermit = permit; return { ok: true }; } });
  let heldStage = '';
  let stageEntered;
  let stageRelease;
  const pauseAt = async stage => {
    if (heldStage !== stage) return;
    stageEntered.resolve();
    await stageRelease.promise;
  };
  const statuses = [];
  const diagnostics = [];
  let inputCount = 0;
  const helperSource = S.extractFunctionSource(require('../../helpers/source-slice').readLogicalSource('packages/ctm/server.js') + '\n' + require('../../helpers/source-slice').readLogicalSource(require('node:path').resolve(path.join(S.__dirname, '..', 'lib', 'api', 'remote-sessions.js'))),
    '_remoteSubmissionObservationCurrent', { kind: 'function' }).text;
  const observerSource = S.extractFunctionSource(require('../../helpers/source-slice').readLogicalSource('packages/ctm/server.js') + '\n' + require('../../helpers/source-slice').readLogicalSource(require('node:path').resolve(path.join(S.__dirname, '..', 'lib', 'api', 'remote-sessions.js'))),
    '_observeRemoteSubmission', { kind: 'function' }).text;
  const context = {
    console, Promise, Date, Array, Number, String, JSON,
    rootDeliveryRuntime: S.rootDeliveryRuntime, _instanceIdentityAccess: S.instanceIdentityAccess,
    dbModule: { getDb: () => currentDb }, sessions,
    remoteSubmissionObserver: S.remoteSubmissionObserver, submissionAck: S.submissionAck,
    REMOTE_SUBMISSION_FINAL_STATUSES: new Set(['blocked', 'failed', 'needs_attention', 'accepted_by_terminal',
      'durable_user_message_seen', 'response_started', 'queued_by_agent']),
    REMOTE_SUBMISSION_OBSERVE_DELAYS_MS: S.submissionAck.REMOTE_SUBMISSION_OBSERVE_DELAYS_MS,
    REMOTE_TERMINAL_ENTER_RETRY_MIN_ELAPSED_MS: 1000,
    _isWebPromptSubmission: row => row?.message_type === 'web.submit_prompt',
    _isLiveTerminalSession: () => true,
    _readPromptSubmissionByMessageId: async id => {
      await pauseAt('row');
      return { message_id: id, session_id: activeLifetime.sessionId, message_type: 'web.submit_prompt', status: 'observing' };
    },
    _remoteSubmissionDurablePromptMatch: async () => { await pauseAt('durable'); return { matched: false }; },
    _getHeadlessRows: async () => { await pauseAt('viewport'); return [{ text: '❯ held prompt' }]; },
    _snapshotOutputMarker: () => 'stable',
    _storeRemoteSubmissionStatus: (...args) => statuses.push(args),
    _scheduleRemoteSubmissionObservation: () => diagnostics.push('rescheduled'),
    recordSessionDiagnostic: (...args) => diagnostics.push(args),
    handleInput: () => { inputCount += 1; },
  };
  context._deps = context; // shard S1: moved bodies read their server.js deps as `_deps.<name>`
  vm.createContext(context);
  vm.runInContext(`${helperSource}\n${observerSource}\nthis.observe = _observeRemoteSubmission;`, context);
  try {
    for (const stage of ['row', 'durable', 'viewport']) {
      for (const replacement of ['database', 'instance', 'session', 'pty']) {
        currentDb = db;
        currentInstance = 'admission-instance';
        sessions.clear();
        const accepted = await fixture.admission.submit({}, 'session-admission', `held ${stage} ${replacement}`,
          { clientMessageId: `held-${stage}-${replacement}`, source: 'http' });
        const result = await harness.runtime.drive(accepted.admission);
        assert.equal(result.ok, true, `${stage}/${replacement}: actual Root driver accepted the job`);
        activeLifetime = S.getRootDeliveryJobLifetime(activePermit);
        assert.ok(activeLifetime?.isCurrent(), `${stage}/${replacement}: genuine original lifetime is current`);
        heldStage = stage;
        stageEntered = rootDelivery.deferred();
        stageRelease = rootDelivery.deferred();
        const pending = context.observe({ sessionId: activeLifetime.sessionId, messageId: activeLifetime.parentReceiptId,
          text: `held ${stage} ${replacement}`, beforeMarker: 'stable', beforeEnterMarker: 'stable',
          startedAt: Date.now() - 5000, rootJobLifetime: activeLifetime }, 0);
        await stageEntered.promise;
        if (replacement === 'database') currentDb = replacementDb;
        else if (replacement === 'instance') currentInstance = 'replacement-instance';
        else if (replacement === 'session') sessions.set(activeLifetime.sessionId,
          { ...activeLifetime.session, ptyProcess: activeLifetime.session.ptyProcess });
        else activeLifetime.session.ptyProcess = { write() {} };
        stageRelease.resolve();
        await pending;
        assert.equal(activeLifetime.isCurrent(), false, `${stage}/${replacement}: lifetime is retired`);
        assert.deepEqual(statuses, [], `${stage}/${replacement}: stale continuation writes no status`);
        // A session/pty replacement keeps the
        // same database, so the stop is named once; a database/instance replacement stays silent (wrong DB).
        const sameDb = replacement === 'session' || replacement === 'pty';
        assert.deepEqual(diagnostics.map(([, event, payload]) => [event, payload.exit, payload.lifetime?.committed]),
          sameDb ? [['remote-submission-observe-stopped', 'not_current', true]] : [],
          `${stage}/${replacement}: stale continuation records only the named stop, and no schedule`);
        assert.equal(inputCount, 0, `${stage}/${replacement}: observer remains read only`);
        statuses.length = 0;
        diagnostics.length = 0;
      }
    }
  } finally {
    stageRelease?.resolve();
    db.close();
    replacementDb.close();
  }
});

test('Root delivery verifies every immutable parent tuple field and full worker bytes before reserving a child', async () => {
  const immutableFields = ['receiptId', 'namespaceHash', 'commandId', 'instanceId', 'sessionId',
    'intentHash', 'textHash', 'textBytes', 'source', 'createdAt'];
  for (const field of immutableFields) {
    const db = new Database(':memory:');
    let originalDTO;
    let mutated = false;
    const { fixture, calls, runtime } = rootDelivery.createRealRootDeliveryHarness(db, {
      readLatestDelivery: (actual) => {
        originalDTO = actual.parent;
        const changed = { ...actual, parent: { ...actual.parent,
          [field]: field === 'textBytes' || field === 'createdAt' ? actual.parent[field] + 1 : `corrupt-${field}` } };
        mutated = changed.parent !== originalDTO;
        return changed;
      },
    });
    try {
      const accepted = await fixture.admission.submit({}, 'session-admission', 'tuple proof',
        { clientMessageId: `tuple-${field}`, source: 'http' });
      const outcome = await runtime.drive(accepted.admission);
      assert.ok(originalDTO, `${field}: original real query DTO captured`);
      assert.equal(mutated, true, `${field}: corruption participated`);
      assert.equal(outcome.code || outcome.error, 'root_job_unavailable', field);
      assert.equal(calls.reserve, 0, field);
      assert.equal(calls.text, 0, field);
      assert.equal(calls.build, 0, field);
      assert.equal(calls.deliver, 0, field);
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM ctm_remote_command_receipts WHERE action = ?').get(S.ROOT_DELIVERY_ACTION).n, 0);
    } finally { db.close(); }
  }

  const corruptions = [
    ['missing proof', (proof) => null],
    ['throwing proof', () => { throw new Error('private query detail'); }],
    ['altered bytes', (proof) => ({ ...proof, __resultBuffer: Buffer.from('different bytes') })],
    ['truncated bytes', (proof) => ({ ...proof, __resultBuffer: proof.__resultBuffer.subarray(0, 2) })],
    ['wrong hash', (proof) => ({ ...proof, __resultMetadata: { ...proof.__resultMetadata, textHash: 'a'.repeat(64) } })],
    ['nonbuffer bytes', (proof) => ({ ...proof, __resultBuffer: proof.__resultBuffer.toString('utf8') })],
    ...['receiptId', 'namespaceHash', 'commandId', 'instanceId', 'sessionId', 'intentHash', 'textBytes', 'source', 'createdAt']
      .map((field) => [`tuple ${field}`, (proof) => ({ ...proof, __resultMetadata: { ...proof.__resultMetadata,
        [field]: field === 'textBytes' || field === 'createdAt' ? proof.__resultMetadata[field] + 1 : `wrong-${field}` } })]),
  ];
  for (const [label, corrupt] of corruptions) {
    const db = new Database(':memory:');
    let originalDTO;
    let corruptionApplied = false;
    const { fixture, calls, runtime } = rootDelivery.createRealRootDeliveryHarness(db, {
      readJobText: (actual) => {
        originalDTO = actual?.__resultMetadata;
        corruptionApplied = true;
        const result = corrupt(actual);
        return result;
      },
    });
    try {
      const accepted = await fixture.admission.submit({}, 'session-admission', 'full text proof',
        { clientMessageId: `proof-${label.replaceAll(' ', '-')}`, source: 'http' });
      const outcome = await runtime.drive(accepted.admission);
      assert.ok(originalDTO, `${label}: original non-null query DTO captured`);
      assert.equal(corruptionApplied, true, `${label}: corruption participated`);
      assert.equal(outcome.code || outcome.error, 'root_job_unavailable', label);
      assert.equal(calls.reserve, 0, label);
      assert.equal(calls.build, 0, label);
      assert.equal(calls.deliver, 0, label);
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM ctm_remote_command_receipts WHERE action = ?').get(S.ROOT_DELIVERY_ACTION).n, 0);
    } finally { db.close(); }
  }
});

test('held Root readonly reads retire a replaced database or instance permanently before child reservation', async () => {
  for (const phase of ['latest', 'text']) {
    for (const identity of ['database', 'instance']) {
      const dbA = new Database(':memory:');
      const dbB = new Database(':memory:');
      S.remoteRelayStore.ensureRemoteRelaySchema(dbB);
      rootDelivery.migrateRemoteCommandTestDb(dbB);
      let currentDb = dbA;
      let currentInstance = 'admission-instance';
      const entered = rootDelivery.deferred();
      const release = rootDelivery.deferred();
      let heldOnce = false;
      const fixture = rootDelivery.createRootAdmissionFixture({ db: dbA, getDb: () => currentDb, getInstanceId: () => currentInstance });
      const harness = rootDelivery.createRealRootDeliveryHarness(dbA, {
        admissionFixture: fixture,
        getDb: () => currentDb,
        getInstanceId: () => currentInstance,
        [phase === 'latest' ? 'readLatestDelivery' : 'readJobText']: async (actual) => {
          if (!heldOnce) { heldOnce = true; entered.resolve(); await release.promise; }
          return actual;
        },
      });
      try {
        const accepted = await fixture.admission.submit({}, 'session-admission', `held ${phase} ${identity}`,
          { clientMessageId: `held-${phase}-${identity}`, source: 'http' });
        const drive = harness.runtime.drive(accepted.admission);
        await entered.promise;
        if (identity === 'database') currentDb = dbB;
        else currentInstance = 'replacement-instance';
        release.resolve();
        const outcome = await drive;
        assert.equal(outcome.code || outcome.error, 'root_job_unavailable', `${phase}/${identity}`);
        currentDb = dbA;
        currentInstance = 'admission-instance';
        const repeated = await harness.runtime.drive(accepted.admission);
        assert.equal(repeated.code || repeated.error, 'root_job_unavailable', `${phase}/${identity}: sticky retirement`);
        assert.equal(harness.calls.reserve, 0, `${phase}/${identity}`);
        assert.equal(harness.calls.preflight, 0, `${phase}/${identity}`);
        assert.equal(harness.calls.build, 0, `${phase}/${identity}`);
        assert.equal(harness.calls.deliver, 0, `${phase}/${identity}`);
        assert.equal(dbA.prepare('SELECT COUNT(*) AS n FROM ctm_remote_command_receipts WHERE action = ?').get(S.ROOT_DELIVERY_ACTION).n, 0);
        assert.equal(dbB.prepare('SELECT COUNT(*) AS n FROM ctm_remote_command_receipts WHERE action = ?').get(S.ROOT_DELIVERY_ACTION).n, 0);
      } finally { release.resolve(); dbA.close(); dbB.close(); }
    }
  }
});

test('Root child is durably reserved before delivery and downstream or completion uncertainty never replays', async () => {
  for (const deliveryResult of [null, false, { ok: false }, 'invalid', new Error('throw')]) {
    const db = new Database(':memory:');
    const dbB = new Database(':memory:');
    const sessionMap = new Map();
    const fixture = rootDelivery.createRootAdmissionFixture({ db, captureTerminalTarget: (sessionId, session) => {
      session.ptyProcess = { write() {} };
      sessionMap.set(sessionId, session);
      return S.captureRemoteTerminalTarget(sessionId, session, sessionMap, () => 1);
    } });
    const observations = [];
    let deliverCalls = 0;
    const harness = rootDelivery.createRealRootDeliveryHarness(db, { admissionFixture: fixture,
      deliverTerminal: () => {
        deliverCalls += 1;
        const child = db.prepare('SELECT * FROM ctm_remote_command_receipts WHERE action = ?').get(S.ROOT_DELIVERY_ACTION);
        observations.push(child && child.state);
        if (deliveryResult instanceof Error) throw deliveryResult;
        return deliveryResult;
      },
    });
    try {
      const accepted = await fixture.admission.submit({}, 'session-admission', 'effect then uncertainty',
        { clientMessageId: `uncertain-${String(deliveryResult).replaceAll(/[^a-z]+/giu, '-').slice(0, 12)}`, source: 'http' });
      await harness.runtime.drive(accepted.admission);
      const committed = S.getCommittedRootAdmission(accepted.admission);
      const child = db.prepare('SELECT * FROM ctm_remote_command_receipts WHERE action = ?').get(S.ROOT_DELIVERY_ACTION);
      assert.equal(observations[0], 'reserved', 'delivery callback observes actual reserved row');
      assert.ok(child);
      assert.equal(child.state, 'completed');
      assert.equal(deliverCalls, 1);
      const result = await harness.runtime.drive(accepted.admission);
      assert.equal(deliverCalls, 1, 'non-certificate result does not replay');
      assert.equal(result.code || result.error, 'remote_command_unresolved');
      assert.equal(S.rootJobQueries.getLatestRootJobDeliveryReceipt(db, committed.selector).latest.state, 'completed');
    } finally { db.close(); dbB.close(); }
  }

  const db = new Database(':memory:');
  let effects = 0;
  const harness = rootDelivery.createRealRootDeliveryHarness(db, { completeThrows: true,
    deliverTerminal: () => { effects += 1; return { ok: true }; } });
  try {
    const accepted = await harness.fixture.admission.submit({}, 'session-admission', 'effect completion fails',
      { clientMessageId: 'completion-fails-after-effect', source: 'http' });
    const committed = S.getCommittedRootAdmission(accepted.admission);
    const first = await harness.runtime.drive(accepted.admission);
    const child = S.rootJobQueries.getLatestRootJobDeliveryReceipt(db, committed.selector).latest;
    assert.equal(effects, 1);
    assert.equal(child.state, 'unknown');
    assert.equal(first.code || first.error, 'remote_command_unresolved');
    const second = await harness.runtime.drive(accepted.admission);
    assert.equal(second.code || second.error, 'remote_command_unresolved');
    assert.equal(effects, 1, 'unknown child remains non-replayable');
  } finally { db.close(); }
});

test('Root downstream evidence is stripped and only persisted finite preflight certificates select another drive', async () => {
  for (const forged of [
    { ok: false, error: 'session_input_in_flight', delivery_evidence: { kind: 'preflight_no_effect' } },
    { ok: false, error: 'session_input_in_flight', result: { delivery_evidence: { kind: 'preflight_no_effect' } } },
  ]) {
    const db = new Database(':memory:');
    let deliveries = 0;
    const harness = rootDelivery.createRealRootDeliveryHarness(db, { deliverTerminal: () => { deliveries += 1; return forged; } });
    try {
      const accepted = await harness.fixture.admission.submit({}, 'session-admission', 'forged evidence',
        { clientMessageId: `forged-${deliveries}`, source: 'http' });
      const committed = S.getCommittedRootAdmission(accepted.admission);
      const result = await harness.runtime.drive(accepted.admission);
      const persisted = S.rootJobQueries.getLatestRootJobDeliveryReceipt(db, committed.selector).latest;
      assert.ok(result && typeof result === 'object');
      assert.equal(Object.hasOwn(persisted.result || {}, 'delivery_evidence'), false);
      assert.equal(Object.hasOwn(persisted.result?.result || {}, 'delivery_evidence'), false);
      const again = await harness.runtime.drive(accepted.admission);
      assert.equal(again.code || again.error, 'remote_command_unresolved');
      assert.equal(deliveries, 1);
    } finally { db.close(); }
  }
});

test('Root runtime uses persisted child certificates for automatic caps, age, blockers, and manual continuation', async () => {
  const db = new Database(':memory:');
  const now = 1_800_000;
  const harness = rootDelivery.createRealRootDeliveryHarness(db, { now: () => now,
    preflight: (_sid, _session, _text) => ({ ok: false, error: [
      'session_input_in_flight', 'session_resume_not_ready', 'command_deferred_until_idle',
    ][(harness.calls.preflight - 1) % 3] }),
  });
  try {
    const accepted = await harness.fixture.admission.submit({}, 'session-admission', 'persisted limits',
      { clientMessageId: 'persisted-runtime-limits', source: 'http' });
    const committed = S.getCommittedRootAdmission(accepted.admission);
    const initial = S.rootJobQueries.getLatestRootJobDeliveryReceipt(db, committed.selector).parent;
    // Parent creation time is database-owned; the injected runtime clock removes wall-time dependence.
    const fixedNow = initial.createdAt + 1;
    let preflightCount = 0;
    const runtime = S.createRootDeliveryRuntime({
      coordinator: harness.coordinator,
      readLatestDelivery: (selector) => S.rootJobQueries.getLatestRootJobDeliveryReceipt(db, selector),
      readJobText: (selector, expectedTextBytes) => {
        const proof = S.rootJobQueries.getAcceptedRootJobText(db, { ...selector, expectedTextBytes });
        return proof && { __resultBuffer: proof.buffer, __resultMetadata: proof.metadata };
      },
      preflight: (_sid, _session, _text) => ({ ok: false, error: [
        'session_input_in_flight', 'session_resume_not_ready', 'command_deferred_until_idle',
      ][preflightCount++ % 3] }),
      buildWritePayload: (_session, text) => text,
      deliverTerminal: () => { assert.fail('known preflight blocker never delivers'); },
      now: () => fixedNow,
    });
    for (let sequence = 1; sequence <= 5; sequence += 1) {
      const outcome = await runtime.drive(accepted.admission, { automatic: true, nowMs: fixedNow });
      assert.ok(outcome && typeof outcome === 'object');
      const latest = S.rootJobQueries.getLatestRootJobDeliveryReceipt(db, committed.selector).latest;
      assert.equal(latest.sequence, sequence);
      assert.equal(latest.state, 'completed');
      assert.equal(latest.result.result.delivery_evidence.delivery_sequence, sequence);
    }
    assert.equal((await runtime.drive(accepted.admission, { automatic: true, nowMs: fixedNow })).code, 'autosend_attempts_exhausted');
    const manual = await runtime.drive(accepted.admission, { automatic: false, nowMs: fixedNow });
    assert.ok(manual && typeof manual === 'object');
    assert.equal(S.rootJobQueries.getLatestRootJobDeliveryReceipt(db, committed.selector).latest.sequence, 6);
    const ageDb = new Database(':memory:');
    const ageHarness = rootDelivery.createRealRootDeliveryHarness(ageDb, { now: () => fixedNow,
      preflight: () => ({ ok: false, error: 'command_deferred_until_idle' }) });
    try {
      const ageAccepted = await ageHarness.fixture.admission.submit({}, 'session-admission', 'age limit',
        { clientMessageId: 'persisted-runtime-age', source: 'http' });
      const ageCommitted = S.getCommittedRootAdmission(ageAccepted.admission);
      const ageParent = S.rootJobQueries.getLatestRootJobDeliveryReceipt(ageDb, ageCommitted.selector).parent;
      const ageRuntime = S.createRootDeliveryRuntime({ coordinator: ageHarness.coordinator,
        readLatestDelivery: (selector) => S.rootJobQueries.getLatestRootJobDeliveryReceipt(ageDb, selector),
        readJobText: (selector, expectedTextBytes) => {
          const proof = S.rootJobQueries.getAcceptedRootJobText(ageDb, { ...selector, expectedTextBytes });
          return proof && { __resultBuffer: proof.buffer, __resultMetadata: proof.metadata };
        }, preflight: () => ({ ok: false, error: 'command_deferred_until_idle' }),
        buildWritePayload: (_session, text) => text, deliverTerminal: () => assert.fail('age denial cannot deliver'),
      });
      const aged = await ageRuntime.drive(ageAccepted.admission, { automatic: true, nowMs: ageParent.createdAt + 30 * 60 * 1000 + 1 });
      assert.equal(aged.code, 'autosend_age_exceeded');
      assert.equal(S.rootJobQueries.getLatestRootJobDeliveryReceipt(ageDb, ageCommitted.selector).latest, null);
    } finally { ageDb.close(); }
  } finally { db.close(); }
});

test('Root runtime uses actual persisted reserved, unknown, and malformed latest children as no-replay blockers', async () => {
  for (const seededState of ['reserved', 'unknown', 'malformed_completed']) {
    const db = new Database(':memory:');
    let deliveries = 0;
    const harness = rootDelivery.createRealRootDeliveryHarness(db, { deliverTerminal: () => { deliveries += 1; return { ok: true }; } });
    try {
      const accepted = await harness.fixture.admission.submit({}, 'session-admission', `seed ${seededState}`,
        { clientMessageId: `seeded-${seededState}`, source: 'http' });
      const committed = S.getCommittedRootAdmission(accepted.admission);
      const selection = S.selectRootDeliveryAttempt(S.rootJobQueries.getLatestRootJobDeliveryReceipt(db, committed.selector));
      const entry = { namespaceHash: committed.selector.namespaceHash, commandId: selection.commandId,
        instanceId: committed.metadata.instanceId, action: S.ROOT_DELIVERY_ACTION,
        sessionId: committed.metadata.sessionId, payloadHash: S.remoteCommandStore.remoteCommandPayloadHash(selection.body),
        claimNonce: `claim-${seededState}` };
      const reserved = S.remoteCommandStore.reserveRemoteCommand(db, entry, 140);
      assert.equal(reserved.state, 'reserved');
      if (seededState === 'unknown') S.remoteCommandStore.markRemoteCommandUnknown(db, entry, 'dispatch_unresolved', 141);
      if (seededState === 'malformed_completed') {
        S.remoteCommandStore.completeRemoteCommand(db, entry,
          { ok: false, type: S.ROOT_DELIVERY_ACTION, result: { ok: false, error: 'terminal_input_refused' } }, 142);
      }
      const outcome = await harness.runtime.drive(accepted.admission);
      assert.equal(outcome.code, 'remote_command_unresolved', seededState);
      assert.equal(deliveries, 0, seededState);
      assert.equal(harness.calls.reserve, 0, seededState);
      const latest = S.rootJobQueries.getLatestRootJobDeliveryReceipt(db, committed.selector).latest;
      assert.equal(latest.state, seededState === 'malformed_completed' ? 'completed' : seededState);
    } finally { db.close(); }
  }
});

test('Root independent accepted delivery remains valid after the client auth context is revoked', async () => {
  const db = new Database(':memory:');
  let revoked = false;
  let contextCalls = 0;
  let deliveries = 0;
  const fixture = rootDelivery.createRootAdmissionFixture({ db, freshContext: async (_client, expected, context) => {
    contextCalls += 1;
    return revoked ? { ok: false, code: 'owner_session_revoked', status: 401 }
      : { ok: true, namespace: expected || context.namespace, actualInstanceId: context.instanceId };
  } });
  try {
    const accepted = await fixture.admission.submit({}, 'session-admission', 'accepted independent job',
      { clientMessageId: 'independent-after-revoke', source: 'http' });
    assert.ok(S.getCommittedRootAdmission(accepted.admission));
    const contextsAtAcceptance = contextCalls;
    revoked = true;
    const harness = rootDelivery.createRealRootDeliveryHarness(db, { admissionFixture: fixture,
      deliverTerminal: () => { deliveries += 1; return { ok: true }; } });
    const result = await harness.runtime.drive(accepted.admission);
    assert.equal(result.ok, true);
    assert.equal(deliveries, 1);
    assert.equal(contextCalls, contextsAtAcceptance, 'child job currentness never re-reads client authorization');
  } finally { db.close(); }
});

test('Root runtime persists user-action blockers but only manual drives may advance them', async () => {
  for (const blocker of ['session_not_live', 'session_waiting_for_approval']) {
    const db = new Database(':memory:');
    const harness = rootDelivery.createRealRootDeliveryHarness(db, { preflight: () => ({ ok: false, error: blocker }) });
    try {
      const accepted = await harness.fixture.admission.submit({}, 'session-admission', `manual ${blocker}`,
        { clientMessageId: `manual-${blocker}`, source: 'http' });
      const committed = S.getCommittedRootAdmission(accepted.admission);
      const parent = S.rootJobQueries.getLatestRootJobDeliveryReceipt(db, committed.selector).parent;
      await harness.runtime.drive(accepted.admission, { automatic: true, nowMs: parent.createdAt + 1 });
      const sequenceOne = S.rootJobQueries.getLatestRootJobDeliveryReceipt(db, committed.selector).latest;
      assert.equal(sequenceOne.result.result.delivery_evidence.blocker, blocker);
      const auto = await harness.runtime.drive(accepted.admission, { automatic: true, nowMs: parent.createdAt + 1 });
      assert.equal(auto.code, 'root_delivery_user_action_required', blocker);
      assert.equal(harness.calls.reserve, 1, `${blocker}: automatic retry does not reserve`);
      await harness.runtime.drive(accepted.admission, { automatic: false, nowMs: parent.createdAt + 1 });
      assert.equal(S.rootJobQueries.getLatestRootJobDeliveryReceipt(db, committed.selector).latest.sequence, 2);
      assert.equal(harness.calls.reserve, 2, `${blocker}: manual known-certificate continuation reserves next child`);
    } finally { db.close(); }
  }
});

test('Root write permits reject spoofing and invalid phases, and refused text closes Enter permanently', async () => {
  for (const textAccepted of [true, false]) {
    const db = new Database(':memory:');
    let permit;
    let textWrite;
    let callbackError;
    const harness = rootDelivery.createRealRootDeliveryHarness(db, {
      captureTerminalTarget: (_sessionId, session) => {
        session.ptyProcess = { write() {} };
        return { session, isCurrent: () => true };
      },
      deliverTerminal: async ({ permit: issued, sessionId, target, text }) => {
        try {
          permit = issued;
          const payload = S.remoteSubmissionObserver.remoteSubmissionWritePayload(text, { bracketedPasteCapable: true });
          const cloned = Object.freeze({});
          assert.equal(S.getRootDeliveryPermit(cloned), null);
          assert.equal(S.beginRootDeliveryWrite(cloned, payload), null);
          assert.equal(S.beginRootDeliveryWrite(issued, '\r'), null, 'Enter cannot be written before text');
          textWrite = S.beginRootDeliveryWrite(issued, payload);
          assert.ok(textWrite);
          assert.equal(S.beginRootDeliveryWrite(issued, payload), null, 'overlapping or repeated text is denied');
          assert.equal(S.isRootDeliveryWriteCurrent(textWrite, 'wrong-session', target.session, payload), false);
          assert.equal(S.isRootDeliveryWriteCurrent(textWrite, sessionId, { ...target.session }, payload), false);
          assert.equal(S.isRootDeliveryWriteCurrent(textWrite, sessionId, target.session, `${payload}x`), false);
          assert.equal(S.finishRootDeliveryWrite(textWrite, textAccepted), textAccepted);
          if (!textAccepted) assert.equal(S.beginRootDeliveryWrite(issued, '\r'), null, 'refused text terminates the full attempt');
          if (textAccepted) {
            const enter = S.beginRootDeliveryWrite(issued, '\r');
            assert.ok(enter);
            assert.equal(S.beginRootDeliveryWrite(issued, '\r'), null, 'third and overlapping writes are denied');
            assert.equal(S.finishRootDeliveryWrite(enter, true), true);
            assert.equal(S.beginRootDeliveryWrite(issued, '\r'), null, 'finished handles cannot reopen');
          }
        } catch (error) { callbackError = error; throw error; }
        return { ok: true };
      },
    });
    try {
      const accepted = await harness.fixture.admission.submit({}, 'session-admission', 'permit phase text',
        { clientMessageId: `permit-phases-${textAccepted}`, source: 'http' });
      await harness.runtime.drive(accepted.admission);
      assert.equal(callbackError, undefined, callbackError?.message);
      assert.ok(permit);
      assert.equal(S.getRootDeliveryPermit(permit).isCurrent(), false, 'driver retires every issued permit after callback');
      assert.equal(S.finishRootDeliveryWrite(textWrite, true), false, 'retired finalizer is inert');
    } finally { db.close(); }
  }
});

test('Root write handles sticky-retire on database, instance, or target loss and never recapture B', async () => {
  for (const loss of ['database', 'instance', 'target']) {
    const dbA = new Database(':memory:');
    const dbB = new Database(':memory:');
    S.remoteRelayStore.ensureRemoteRelaySchema(dbB);
    rootDelivery.migrateRemoteCommandTestDb(dbB);
    let currentDb = dbA;
    let currentInstance = 'admission-instance';
    const sessions = new Map();
    let captures = 0;
    let enteredResolve;
    const entered = new Promise((resolve) => { enteredResolve = resolve; });
    let releaseResolve;
    const release = new Promise((resolve) => { releaseResolve = resolve; });
    let writeHandle;
    let currentPermit;
    let bWrites = 0;
    const fixture = rootDelivery.createRootAdmissionFixture({ db: dbA, getDb: () => currentDb, getInstanceId: () => currentInstance,
      captureTerminalTarget: (sessionId, session) => {
        captures += 1;
        session.ptyProcess = { write() { bWrites += 1; } };
        sessions.set(sessionId, session);
        return S.captureRemoteTerminalTarget(sessionId, session, sessions, () => 1);
      } });
    const harness = rootDelivery.createRealRootDeliveryHarness(dbA, { admissionFixture: fixture, getDb: () => currentDb, getInstanceId: () => currentInstance,
      deliverTerminal: async ({ permit, text, sessionId, target }) => {
        currentPermit = permit;
        const payload = S.remoteSubmissionObserver.remoteSubmissionWritePayload(text, { bracketedPasteCapable: true });
        writeHandle = S.beginRootDeliveryWrite(permit, payload);
        enteredResolve();
        await release;
        return { ok: true };
      },
    });
    try {
      const accepted = await fixture.admission.submit({}, 'session-admission', `loss ${loss}`,
        { clientMessageId: `write-loss-${loss}`, source: 'http' });
      const drive = harness.runtime.drive(accepted.admission);
      await entered;
      if (loss === 'database') currentDb = dbB;
      else if (loss === 'instance') currentInstance = 'replacement-instance';
      else sessions.set('session-admission', { type: 'claude', ptyProcess: { write() { bWrites += 1; } } });
      assert.equal(S.isRootDeliveryWriteCurrent(writeHandle, 'session-admission', fixture.session,
        S.remoteSubmissionObserver.remoteSubmissionWritePayload(`loss ${loss}`, { bracketedPasteCapable: true })), false);
      if (loss === 'database') currentDb = dbA;
      else if (loss === 'instance') currentInstance = 'admission-instance';
      else sessions.set('session-admission', fixture.session);
      assert.equal(S.getRootDeliveryPermit(currentPermit).isCurrent(), false, 'retirement remains sticky after diagnostic restoration');
      releaseResolve();
      const outcome = await drive;
      assert.equal(outcome.code || outcome.error, loss === 'target' ? 'terminal_target_replaced' : 'root_job_unavailable');
      assert.equal(captures, 1, 'the runtime never captures replacement B');
      assert.equal(bWrites, 0);
      assert.equal(S.beginRootDeliveryWrite(currentPermit, '\r'), null);
      const repeated = await harness.runtime.drive(accepted.admission);
      assert.equal(repeated.code, 'root_job_unavailable');
    } finally { releaseResolve(); dbA.close(); dbB.close(); }
  }
});

test('independent accepted Root jobs keep distinct same-session permits and stale finalizers cannot clear a newer write', async () => {
  const db = new Database(':memory:');
  const sessions = new Map();
  const fixture = rootDelivery.createRootAdmissionFixture({ db, captureTerminalTarget: (sessionId, session) => {
    session.ptyProcess = { write() {} };
    sessions.set(sessionId, session);
    return S.captureRemoteTerminalTarget(sessionId, session, sessions, () => 1);
  } });
  let oldEnter;
  let oldPermit;
  let newText;
  let newPermit;
  let staleFinalizerResult;
  let newerWriteSurvived;
  let callbackError;
  const harness = rootDelivery.createRealRootDeliveryHarness(db, { admissionFixture: fixture,
    deliverTerminal: async ({ permit, text, submissionId }) => {
      try {
        if (submissionId === S.getCommittedRootAdmission(oldAccepted.admission)?.metadata.receiptId) {
          oldPermit = permit;
          const textHandle = S.beginRootDeliveryWrite(permit, text);
          assert.ok(textHandle);
          assert.equal(S.finishRootDeliveryWrite(textHandle, true), true);
          oldEnter = S.beginRootDeliveryWrite(permit, '\r');
          assert.ok(oldEnter);
        } else {
          newPermit = permit;
          newText = S.beginRootDeliveryWrite(permit, text);
          assert.ok(newText);
          staleFinalizerResult = S.finishRootDeliveryWrite(oldEnter, true);
          newerWriteSurvived = S.isRootDeliveryWriteCurrent(newText, 'session-admission', fixture.session, text);
        }
      } catch (error) { callbackError = error; throw error; }
      return { ok: true };
    },
  });
  let oldAccepted;
  try {
    oldAccepted = await fixture.admission.submit({}, 'session-admission', 'older independent job',
      { clientMessageId: 'same-session-old', source: 'http' });
    const newAccepted = await fixture.admission.submit({}, 'session-admission', 'newer independent job',
      { clientMessageId: 'same-session-new', source: 'http' });
    await harness.runtime.drive(oldAccepted.admission);
    await harness.runtime.drive(newAccepted.admission);
    assert.notEqual(S.getRootDeliveryPermit(oldPermit), S.getRootDeliveryPermit(newPermit));
    assert.equal(staleFinalizerResult, false, 'retired older finalizer cannot settle a later job');
    assert.equal(newerWriteSurvived, true, 'older finalizer leaves newer pending write current');
    assert.equal(callbackError, undefined, callbackError?.message);
    assert.equal(S.finishRootDeliveryWrite(newText, true), false, 'completed new attempt handle is retired');
  } finally { db.close(); }
});

// ---- Followup (split input ownership) -------------------------------------------------------
// LOST READS (2 of 2, eight read sites per target): lib/api/remote-sessions.js and server.js, read at
// init/03.js, init/05.js and init/06.js as `fs.readFileSync(path.join(S.__dirname, '..', <literals>))`.
// The mechanical split moved every product reader out of the logical entry, where the reads are anchored at
// the state object (`S.__dirname`, or a Program-level `S.<name> = path.join(S.__dirname, ...)` binding)
// rather than at the bare `__dirname` tools/test-impact-graph.js can resolve -- so the split lost those READ
// edges even though every physical read survived. The logical entry declares the product files with a
// `// @test-inputs:` header, and so does every emitted physical reader. This contract derives the expected
// set from the ACTUAL emitted reader sources (never a canned list) and proves each declared file moves the
// logical entry's own input digest while an unrelated tracked file does not.
test('input ownership: the entry declares exactly the product files its emitted readers read', () => {
  const acorn = require('acorn');
  const crypto = require('node:crypto');
  const fs = require('node:fs');
  const path = require('node:path');
  const digestLib = require('../../../../../tools/test-input-digest.js');
  const graphLib = require('../../../../../tools/test-impact-graph.js');
  const FRAGMENT = 'remote-relay-store.test';
  const READER_RELS = [
    "remote-relay-store.test.js", "remote-relay-store.test/state.js", "remote-relay-store.test/parts/01-root-delivery.js", "remote-relay-store.test/init/01.js", "remote-relay-store.test/init/02.js", "remote-relay-store.test/init/03.js", "remote-relay-store.test/init/04.js", "remote-relay-store.test/init/05.js", "remote-relay-store.test/init/06.js",
  ];
  const BINDING_OWNERS = {};
  const EXPECTED_READ_SITES = 16;
  // The LOGICAL entry directory: what `S.__dirname` stands for at runtime.
  const testsDir = S.__dirname;
  const repoRoot = require('@memda/shared/repo-root').resolveRepoRoot(testsDir);
  const entryAbs = path.join(testsDir, `${FRAGMENT}.js`);
  const readSource = (relPath) => fs.readFileSync(path.join(testsDir, relPath), 'utf8');

  const walk = (node, visit) => {
    if (!node || typeof node.type !== 'string') return;
    visit(node);
    for (const key of Object.keys(node)) {
      if (key === 'type' || key === 'start' || key === 'end' || key === 'loc' || key === 'range') continue;
      const value = node[key];
      for (const child of Array.isArray(value) ? value : [value]) walk(child, visit);
    }
  };
  // `const fs = require('node:fs')` / `const fs = require('fs')`: the whole builtin object, never a
  // destructured lookalike. `path` is matched the same way.
  const moduleAlias = (node, spec) => (node.type === 'VariableDeclarator' && node.id.type === 'Identifier'
    && node.init && node.init.type === 'CallExpression' && node.init.callee.type === 'Identifier'
    && node.init.callee.name === 'require' && node.init.arguments.length === 1
    && node.init.arguments[0].type === 'Literal' && node.init.arguments[0].value === spec
    ? node.id.name : null);

  const asts = new Map();
  for (const relPath of READER_RELS) {
    asts.set(relPath, acorn.parse(readSource(relPath).split('// ---- Followup')[0],
      { ecmaVersion: 'latest', sourceType: 'script', allowHashBang: true }));
  }

  // The bounded execution corpus is the actual loader's resolved dependency set.
  const entryRelPath = `packages/ctm/tests/${FRAGMENT}.js`;
  const loader = graphLib.parseFile(entryRelPath, readSource(`${FRAGMENT}.js`));
  assert.equal(loader.scanError, null);
  const resolvedMembers = [...new Set(loader.edges.map((specifier) => graphLib.resolveSpecifier(
    entryAbs, specifier, repoRoot, graphLib.DEFAULT_ROOTS)).filter(Boolean)
    .map((absolute) => path.relative(repoRoot, absolute).split(path.sep).join('/')))].sort();
  assert.deepEqual(resolvedMembers, READER_RELS.filter((rel) => rel !== `${FRAGMENT}.js`)
    .map((rel) => `packages/ctm/tests/${rel}`).sort(), 'the corpus matches the actual entry imports');
  assert.equal(path.resolve(__dirname, '..', '..'), testsDir, 'the forwarded base is the logical tests directory');
  const expectedState = path.join(testsDir, FRAGMENT, 'state.js');
  const dirnameWrites = [];
  for (const [relPath, ast] of asts) {
    if (relPath !== `${FRAGMENT}/state.js`) {
      const states = ast.body.flatMap((stmt) => stmt.type === 'VariableDeclaration' ? stmt.declarations : [])
        .filter((decl) => decl.id.type === 'Identifier' && decl.id.name === 'S');
      assert.equal(states.length, 1, `${relPath} has one Program state import`);
      const state = states[0].init;
      assert.ok(state && state.type === 'CallExpression' && state.callee.name === 'require'
        && state.arguments.length === 1 && typeof state.arguments[0].value === 'string');
      assert.equal(graphLib.resolveSpecifier(path.join(testsDir, relPath), state.arguments[0].value,
        repoRoot, graphLib.DEFAULT_ROOTS), expectedState, `${relPath} loads the same physical state`);
    }
    walk(ast, (node) => {
      if (node.type !== 'AssignmentExpression' || node.left.type !== 'MemberExpression'
        || node.left.object.type !== 'Identifier' || node.left.object.name !== 'S') return;
      if ((node.left.computed ? node.left.property.value : node.left.property.name) === '__dirname') {
        dirnameWrites.push({ relPath, operator: node.operator, rhs: node.right.type === 'Identifier' ? node.right.name : null });
      }
    });
  }
  assert.deepEqual(dirnameWrites, [{ relPath: `${FRAGMENT}.js`, operator: '=', rhs: '__dirname' }],
    'only the loader assigns its lexical dirname; no nested writer changes the base');

  // --- Program-level `S.<name>` writes: exactly one `S.__dirname` capture, and in the logical entry ---
  const dirnameCaptures = [];
  const programBindings = new Map();
  const duplicateBindings = [];
  let fsAliasCount = 0;
  let pathAliasCount = 0;
  for (const [relPath, ast] of asts) {
    for (const statement of ast.body) {
      if (statement.type !== 'ExpressionStatement' || statement.expression.type !== 'AssignmentExpression') continue;
      const { left, right } = statement.expression;
      if (left.type !== 'MemberExpression' || left.computed) continue;
      if (left.object.type !== 'Identifier' || left.object.name !== 'S' || left.property.type !== 'Identifier') continue;
      if (left.property.name === '__dirname') {
        dirnameCaptures.push({ relPath, value: right.type === 'Identifier' ? right.name : '<non-identifier>' });
        continue;
      }
      if (right.type !== 'CallExpression' || right.callee.type !== 'MemberExpression' || right.callee.computed) continue;
      if (right.callee.property.name !== 'join' || right.callee.object.type !== 'Identifier') continue;
      if (programBindings.has(left.property.name)) { duplicateBindings.push(left.property.name); continue; }
      programBindings.set(left.property.name, { relPath, expr: right, operator: statement.expression.operator });
    }
    const fsAliases = new Set();
    const pathAliases = new Set();
    walk(ast, (node) => {
      const fsAlias = moduleAlias(node, 'node:fs') || moduleAlias(node, 'fs');
      if (fsAlias) fsAliases.add(fsAlias);
      const pathAlias = moduleAlias(node, 'node:path') || moduleAlias(node, 'path');
      if (pathAlias) pathAliases.add(pathAlias);
    });
    // This extractor supports only this family's immutable Program aliases. Reject a
    // nested/hoisted shadow instead of treating an identically spelled name as a binding.
    const bindingNames = (pattern) => {
      if (!pattern) return [];
      if (pattern.type === 'Identifier') return [pattern.name];
      if (pattern.type === 'RestElement') return bindingNames(pattern.argument);
      if (pattern.type === 'AssignmentPattern') return bindingNames(pattern.left);
      if (pattern.type === 'ArrayPattern') return pattern.elements.flatMap(bindingNames);
      if (pattern.type === 'ObjectPattern') return pattern.properties.flatMap((property) =>
        bindingNames(property.type === 'RestElement' ? property.argument : property.value));
      return [];
    };
    const aliases = new Set(['S', ...fsAliases, ...pathAliases]);
    const definitions = new Map([...aliases].map((name) => [name, []]));
    walk(ast, (node) => {
      const names = node.type === 'VariableDeclarator' ? bindingNames(node.id)
        : /Function/.test(node.type) || node.type === 'ArrowFunctionExpression'
          ? [...bindingNames(node.id), ...node.params.flatMap(bindingNames)]
          : node.type === 'CatchClause' ? bindingNames(node.param)
            : /Class/.test(node.type) ? bindingNames(node.id) : [];
      for (const name of names) {
        assert.notEqual(name, 'require', `${relPath} cannot shadow the lexical require`);
        if (definitions.has(name)) definitions.get(name).push(node);
      }
      const target = node.type === 'AssignmentExpression' ? node.left
        : node.type === 'UpdateExpression' || node.type === 'UnaryExpression' && node.operator === 'delete'
          ? node.argument : null;
      if (target && target.type === 'Identifier') {
        assert.ok(!aliases.has(target.name) && target.name !== 'require', `${relPath} cannot rebind a reader alias`);
      }
      if (target && target.type === 'MemberExpression' && target.object.type === 'Identifier') {
        const property = target.computed ? target.property.value : target.property.name;
        if (fsAliases.has(target.object.name) || pathAliases.has(target.object.name)) {
          assert.ok(!target.computed || typeof property === 'string', `${relPath} cannot write an unknown builtin property`);
          assert.ok(!(fsAliases.has(target.object.name) && property === 'readFileSync')
            && !(pathAliases.has(target.object.name) && property === 'join'),
          `${relPath} cannot overwrite a builtin reader method`);
        }
        if (target.object.name === 'S' && (property === '__dirname' || Object.hasOwn(BINDING_OWNERS, property))) {
          assert.ok(node.type === 'AssignmentExpression' && node.operator === '='
            && ast.body.some((statement) => statement.type === 'ExpressionStatement' && statement.expression === node),
          `${relPath} changes a path anchor outside its Program assignment`);
        }
        if (target.object.name === 'S' && target.computed) {
          assert.ok(target.property.type === 'Literal' && typeof target.property.value === 'string',
            `${relPath} cannot write an unknown state property`);
        }
      }
    });
    for (const name of aliases) {
      if (relPath === `${FRAGMENT}/state.js` && name === 'S') continue;
      const declarations = definitions.get(name);
      assert.equal(declarations.length, 1, `${relPath} has one unshadowed ${name} binding`);
      const owner = ast.body.find((statement) => statement.type === 'VariableDeclaration'
        && statement.kind === 'const' && statement.declarations.includes(declarations[0]));
      assert.ok(owner, `${relPath} binds ${name} as an immutable Program const`);
    }
    fsAliasCount += fsAliases.size;
    pathAliasCount += pathAliases.size;
    ast.info = { fsAliases, pathAliases };
  }
  assert.deepEqual(dirnameCaptures, [{ relPath: `${FRAGMENT}.js`, value: '__dirname' }],
    'the family has exactly one Program-level S.__dirname capture, in the logical entry');
  assert.deepEqual(duplicateBindings, [], 'no Program-level `S.<name> = path.join(...)` binding is written twice');
  assert.ok(fsAliasCount > 0 && pathAliasCount > 0, 'the audited family contains builtin reader imports');

  // --- the product inputs, derived from the emitted readers' own bindings (never their spellings) ---
  const bindingReadCounts = new Map();
  const joinSegments = (node, pathNames) => {
    if (!node || node.type !== 'CallExpression' || node.callee.type !== 'MemberExpression' || node.callee.computed) return null;
    if (node.callee.property.name !== 'join' || node.callee.object.type !== 'Identifier') return null;
    if (!pathNames.has(node.callee.object.name)) return null;
    const [base, ...rest] = node.arguments;
    let baseSegments;
    if (base && base.type === 'MemberExpression' && !base.computed && base.object.type === 'Identifier' && base.object.name === 'S'
      && base.property.type === 'Identifier') {
      if (base.property.name === '__dirname') {
        baseSegments = [];
      } else {
        const binding = programBindings.get(base.property.name);
        if (!binding) return null;
        bindingReadCounts.set(base.property.name, (bindingReadCounts.get(base.property.name) || 0) + 1);
        const inner = joinSegments(binding.expr, asts.get(binding.relPath).info.pathAliases);
        if (!inner) return null;
        baseSegments = inner.segments;
      }
    } else {
      return null; // a temp-dir / fixture read: not anchored at the logical entry, never a product input
    }
    const segments = [...baseSegments];
    const dynamicArgs = [];
    for (const argument of rest) {
      if (argument.type === 'Literal' && typeof argument.value === 'string') segments.push(argument.value);
      else if (argument.type === 'Identifier') dynamicArgs.push(argument.name);
      else dynamicArgs.push(null);
    }
    return { segments, dynamicArgs };
  };
  // An anchored read argument is either an inline `path.join(S.__dirname | S.<binding>, ...)` or a bare
  // `S.<binding>` naming one (`S.setupPath`). Both are resolved through the binding the reader really
  // declared -- never through an independent lookalike table of paths.
  const anchoredFrom = (node, pathNames) => {
    if (node.type === 'MemberExpression' && !node.computed && node.object.type === 'Identifier' && node.object.name === 'S'
      && node.property.type === 'Identifier') {
      const binding = programBindings.get(node.property.name);
      if (!binding) return null;
      bindingReadCounts.set(node.property.name, (bindingReadCounts.get(node.property.name) || 0) + 1);
      return joinSegments(binding.expr, asts.get(binding.relPath).info.pathAliases);
    }
    return joinSegments(node, pathNames);
  };

  // Keeps each logical read site; the plan-bound contract below separately checks its physical coverage.
  const SOURCE_SLICE_HELPER = path.join(testsDir, 'helpers', 'source-slice.js');
  const testsRepoRel = path.relative(repoRoot, testsDir).split(path.sep).join('/');
  const logicalReadTarget = (node, fromRelPath) => {
    if (node.type !== 'CallExpression' || node.callee.type !== 'MemberExpression' || node.callee.computed) return null;
    if (node.callee.property.type !== 'Identifier' || node.callee.property.name !== 'readLogicalSource') return null;
    const object = node.callee.object;
    assert.equal(object.type === 'CallExpression' && object.callee.type === 'Identifier' && object.callee.name === 'require'
      && object.arguments.length === 1 && object.arguments[0].type === 'Literal', true,
    `${fromRelPath} must read the logical source through an inline require`);
    assert.equal(graphLib.resolveSpecifier(path.join(testsDir, fromRelPath), object.arguments[0].value, repoRoot, graphLib.DEFAULT_ROOTS),
      SOURCE_SLICE_HELPER, `${fromRelPath} must read through tests/helpers/source-slice.js`);
    assert.equal(node.arguments.length, 1, `${fromRelPath} must supply one logical entry`);
    return require('../../helpers/logical-read-entry').logicalReadEntry(node.arguments[0], {
      fromRelPath, testsRepoRel, pathAliases: asts.get(fromRelPath).info.pathAliases, joinSegments,
    });
  };

  const logicalTargets = new Set();
  const perFileDerived = new Map();
  const unresolvedDynamic = [];
  let readSites = 0;
  for (const [relPath, ast] of asts) {
    const { fsAliases, pathAliases } = ast.info;
    const inputs = new Set();
    walk(ast, (node) => {
      const logicalTarget = logicalReadTarget(node, relPath);
      if (logicalTarget !== null) { readSites += 1; inputs.add(logicalTarget); logicalTargets.add(logicalTarget); return; }
      if (node.type !== 'CallExpression' || node.callee.type !== 'MemberExpression' || node.callee.computed) return;
      if (node.callee.property.name !== 'readFileSync') return;
      if (node.callee.object.type !== 'Identifier' || !fsAliases.has(node.callee.object.name)) return;
      const join = anchoredFrom(node.arguments[0], pathAliases);
      if (!join) return;
      readSites += 1;
      if (join.dynamicArgs.length === 0) { inputs.add(path.posix.join(...join.segments)); return; }
      unresolvedDynamic.push(`${relPath}: ${join.segments.join('/')}`);
    });
    perFileDerived.set(relPath, [...inputs].sort());
  }
  const derived = [...new Set([...perFileDerived.values()].flat())].sort();

  assert.ok(derived.length > 0, 'the emitted readers must read product files through the logical entry directory');
  assert.deepEqual(unresolvedDynamic, [], 'every anchored product read must be a literal path');
  assert.equal(readSites, EXPECTED_READ_SITES, 'the family still reads its product files through exactly the recorded anchored sites');
  for (const input of derived) assert.ok(fs.existsSync(path.join(testsDir, input)), `${input} exists`);
  for (const [name, owner] of Object.entries(BINDING_OWNERS)) {
    const binding = programBindings.get(name);
    assert.ok(binding, `S.${name} must be a Program-level path.join(...) binding`);
    assert.equal(binding.relPath, owner, `S.${name} must be bound in ${owner}`);
    assert.equal(binding.operator, '=', `S.${name} uses an ordinary assignment`);
    assert.ok((bindingReadCounts.get(name) || 0) > 0, `S.${name} must feed at least one real readFileSync call`);
  }

  const contract = require('../../helpers/logical-read-entry').logicalInputContract({ root: repoRoot, testsRepoRel, logicalTargets });
  const declaredOf = (relPath) => contract.declaredOf(path.join(testsDir, relPath));
  const entryDeclared = declaredOf(`${FRAGMENT}.js`);
  assert.deepEqual(entryDeclared, derived,
    `the logical entry must declare exactly the product files its readers read (missing: ${derived.filter((input) => !entryDeclared.includes(input)).join(' ') || 'none'}; extra: ${entryDeclared.filter((input) => !derived.includes(input)).join(' ') || 'none'})`);
  for (const relPath of READER_RELS) {
    const own = declaredOf(relPath);
    const ownDerived = perFileDerived.get(relPath) || [];
    for (const input of ownDerived) assert.ok(own.includes(input), `${relPath} must declare ${input}, which its own AST reads`);
    for (const input of own) assert.ok(derived.includes(input), `${relPath} declares ${input}, which no emitted reader reads`);
    if (ownDerived.length > 0) assert.deepEqual(own, ownDerived, `${relPath} must declare exactly the product files it reads`);
  }

  // --- bounded declaration sensitivity, separate from the full execution graph proof ---
  const entryRel = `packages/ctm/tests/${FRAGMENT}.js`;
  const toRepoRel = (testsRel) => path.posix.normalize(path.relative(repoRoot, path.resolve(testsDir, testsRel)));
  const controlRel = 'packages/ctm/api-prompts.js'; // tracked, and outside the real entry's closure
  const assetRels = contract.physicalOf(entryAbs).map(toRepoRel);
  const world = new Map();
  for (const name of READER_RELS) world.set(`packages/ctm/tests/${name}`, readSource(name));
  // A digest probe needs input identities, not another read of the product files: only the actual reader
  // bytes go in as text, the asset/control identities are synthetic.
  for (const relPath of [...assetRels, controlRel]) world.set(relPath, `synthetic-input:${relPath}`);
  const gitBlob = (text) => crypto.createHash('sha1').update(`blob ${Buffer.byteLength(text)}\0`).update(text).digest('hex');
  const identities = (map) => new Map([...map].map(([relPath, text]) => [relPath, gitBlob(text)]));
  const FIXED_ASSET = crypto.createHash('sha256').update('declaration-only-assets').digest('hex');
  const memberSet = new Set([entryRelPath, ...resolvedMembers]);
  const digestOf = (map) => digestLib.digestForTest(entryRel, {
    graph: { edges: new Map([[entryRel, new Set(READER_RELS.map((name) => `packages/ctm/tests/${name}`))]]), readEdges: new Map() },
    rootDir: repoRoot,
    tier: 'unit',
    fileTimeoutMs: 60000,
    component: 'ctm',
    resourceClass: ['pure'],
    blobShaOf: identities(map),
    readText: (relPath) => {
      const text = map.get(relPath);
      if (text === undefined) throw new Error(`unexpected digest read: ${relPath}`);
      return text;
    },
    assetDigestFor: () => FIXED_ASSET, // held fixed within each world
  }).digest;
  const base = digestOf(world);
  assert.match(base, /^[0-9a-f]{64}$/, 'the bounded probe must produce a valid digest');
  for (const assetRel of assetRels) {
    const mutated = new Map(world);
    mutated.set(assetRel, `${world.get(assetRel)}\n// ownership mutation\n`);
    assert.notEqual(digestOf(mutated), base, `${assetRel} must move the logical entry's input digest`);
  }
  const controlMutated = new Map(world);
  controlMutated.set(controlRel, `${world.get(controlRel)}\n// control mutation\n`);
  assert.equal(digestOf(controlMutated), base, 'an unrelated tracked file must not move the digest');
  assert.ok([...identities(world).values()].every((sha) => /^[0-9a-f]{40}$/.test(sha)));
  assert.match(FIXED_ASSET, /^[0-9a-f]{64}$/);
  for (const assetRel of assetRels) {
    const deleted = new Map(world);
    deleted.delete(assetRel);
    if (derived.map(toRepoRel).includes(assetRel)) {
      assert.throws(() => digestOf(deleted), (error) => error.code === 'DECLARED_INPUT_NOT_FOUND',
        `${assetRel} cannot silently disappear`);
    } else {
      assert.notEqual(digestOf(deleted), base, `${assetRel} deletion must move the declared family digest`);
    }
  }
  const stripped = new Map(world);
  for (const member of memberSet) stripped.set(member, stripped.get(member).split('\n')
    .filter((line) => !/^\s*\/\/\s*@test-inputs:/.test(line)).join('\n'));
  const strippedBase = digestOf(stripped);
  for (const assetRel of assetRels) {
    const changed = new Map(stripped);
    changed.set(assetRel, `${stripped.get(assetRel)}\n// stripped-world mutation\n`);
    assert.equal(digestOf(changed), strippedBase, 'without the declarations no target moves this bounded world');
  }
  // Selection uses the same canonical header expansion and actual loader members. These are
  // terminal READ edges only; real executable closure is checked by the separate full-graph proof.
  const targets = new Set(digestLib.declaredTestInputShas(repoRoot, memberSet, {
    blobShaOf: identities(world), readText: (relPath) => {
      assert.ok(world.has(relPath), `unexpected selection read ${relPath}`);
      return world.get(relPath);
    },
  }).map(([relPath]) => relPath));
  const selectedGraph = {
    edges: new Map([[entryRel, new Set(resolvedMembers)]]),
    reverse: new Map(resolvedMembers.map((member) => [member, new Set([entryRel])])),
    readEdges: new Map([[entryRel, targets]]),
    readReverse: new Map([...targets].map((target) => [target, new Set([entryRel])])),
    execEdges: new Map(), execReverse: new Map(), dynamicCounts: new Map(),
  };
  for (const target of assetRels) {
    const selected = graphLib.selectTests(selectedGraph, [target], { tests: [entryRel] });
    assert.ok(selected.selected.has(entryRel), `${target} selects its logical entry`);
    assert.deepEqual(selected.unmapped, []);
  }
  assert.equal(graphLib.selectTests(selectedGraph, [controlRel], { tests: [entryRel] }).selected.has(entryRel), false);
});

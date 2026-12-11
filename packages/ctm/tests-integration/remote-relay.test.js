'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');
const WebSocket = require('ws');

const dbModule = require('../db');
const remoteStore = require('../lib/remote-relay-store');
const remoteProtocol = require('../lib/remote-relay-protocol');
const remoteCommandStore = require('../lib/remote-command-store');
const { deriveRemoteCommandNamespace } = require('../lib/remote-command-context');
const { resolveTableDbPath } = require('../lib/domain-db-paths');
const mobileAuthStore = require('../lib/mobile-auth-store');
const tempDb = require('../tests/helpers/temp-db');
const { startServer } = require('../tests/helpers/server-fixture');
const { waitFor, hangGuardMsFor } = require('../../../tools/wait-for');
const { testFetch } = require('../../../tools/test-http');

function initTempDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-remote-relay-'));
  const db = tempDb.cloneDb(dir, { name: "task-manager.db", dbModule: dbModule });
  remoteStore.ensureRemoteRelaySchema(db);
  return { db, dir };
}

function closeTempDb(dir) {
  try { dbModule.closeDb({ checkpointMode: 'NONE' }); } catch {}
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
}

function message(type, body = {}, extra = {}) {
  return {
    id: extra.id || `msg_${Math.random().toString(36).slice(2)}`,
    type,
    version: 1,
    account_id: 'acct_test',
    instance_id: 'ctm_test',
    device_id: extra.device_id || 'device_test',
    created_at: new Date().toISOString(),
    body,
  };
}

test('remote relay status creates a stable local instance without a generic proxy', () => {
  const { db, dir } = initTempDb();
  try {
    const first = remoteStore.buildRemoteStatus(db);
    const second = remoteStore.buildRemoteStatus(db);
    assert.equal(first.ok, true);
    assert.equal(first.instance.id, second.instance.id);
    assert.equal(first.relay.outbound_only, true);
    assert.equal(first.capabilities.typed_messages, true);
    assert.equal(first.capabilities.generic_proxy, false);
    assert.equal(first.capabilities.high_risk_remote_actions, false);
  } finally {
    closeTempDb(dir);
  }
});

test('remote relay status reports hosted pairing only when the production relay is connected', () => {
  const { db, dir } = initTempDb();
  try {
    const localOnly = remoteStore.buildRemoteStatus(db, {
      hostedPairing: true,
      connected: false,
      instance: {
        relayAccountId: 'acct_1',
        relayUrl: 'https://relay.example.test',
        mobileUrl: 'https://m.example.test',
      },
    });
    assert.equal(localOnly.configured, true);
    assert.equal(localOnly.connected, false);
    assert.equal(localOnly.production_ready, false);
    assert.equal(localOnly.capabilities.hosted_pairing, false);
    assert.equal(localOnly.pairing.hosted_pairing, true);
    assert.equal(localOnly.pairing.hosted_pairing_ready, false);
    assert.equal(localOnly.relay.status, 'local_ready');

    const production = remoteStore.buildRemoteStatus(db, {
      hostedPairing: true,
      connected: true,
    });
    assert.equal(production.connected, true);
    assert.equal(production.production_ready, true);
    assert.equal(production.capabilities.hosted_pairing, true);
    assert.equal(production.pairing.hosted_pairing_ready, true);
    assert.equal(production.relay.status, 'connected');
  } finally {
    closeTempDb(dir);
  }
});

test('ensureRemoteRelaySchema runs the write-locked exec once per handle, then memoizes', () => {
  // The schema-ensure runs db.exec(CREATE TABLE …), which takes the SQLite write
  // lock. Status polls (/api/phone/health) hit this constantly; memoizing keeps
  // the poll path lock-free after the first (low-contention startup) ensure.
  let execCount = 0;
  const fakeDb = { exec() { execCount += 1; } };
  remoteStore.ensureRemoteRelaySchema(fakeDb);
  remoteStore.ensureRemoteRelaySchema(fakeDb);
  remoteStore.ensureRemoteRelaySchema(fakeDb);
  assert.equal(execCount, 1, 'schema exec must run once then be memoized per handle');

  remoteStore.ensureRemoteRelaySchema(fakeDb, { force: true });
  assert.equal(execCount, 2, 'force must bypass the memo');

  // A distinct handle (e.g. after closeDb/initDb reconnect) must be re-ensured.
  let otherExecCount = 0;
  const otherDb = { exec() { otherExecCount += 1; } };
  remoteStore.ensureRemoteRelaySchema(otherDb);
  assert.equal(otherExecCount, 1, 'a new db handle must re-ensure its schema');
});

test('ensureRemoteRelaySchema that throws while ensuring is not memoized (retried next call)', () => {
  let calls = 0;
  const fakeDb = {
    exec() {
      calls += 1;
      if (calls === 1) throw Object.assign(new Error('SQLite write lock busy'), { code: 'SQLITE_WRITE_LOCK_BUSY' });
    },
  };
  assert.throws(() => remoteStore.ensureRemoteRelaySchema(fakeDb), /write lock busy/);
  // The first attempt threw before memoizing, so the next call retries and succeeds.
  remoteStore.ensureRemoteRelaySchema(fakeDb);
  remoteStore.ensureRemoteRelaySchema(fakeDb);
  assert.equal(calls, 2, 'a failed ensure must not be cached as done');
});

test('buildRemoteStatus fails open with a degraded snapshot when the write lock is busy', () => {
  // Reproduces the crash path: the one-time schema-ensure hits SQLITE_WRITE_LOCK_BUSY.
  // Pre-fix this threw out of an unguarded HTTP read path -> uncaughtException ->
  // fatal exit -> launchd crash loop. It must now fail open instead.
  const busy = Object.assign(new Error('SQLite write lock busy'), { code: 'SQLITE_WRITE_LOCK_BUSY' });
  const fakeDb = {
    exec() { throw busy; },
    prepare() { throw new Error('must not reach SELECT when schema-ensure is busy'); },
  };
  const status = remoteStore.buildRemoteStatus(fakeDb);
  assert.equal(status.ok, true);
  assert.equal(status.degraded, true);
  assert.equal(status.degraded_reason, 'db_write_lock_busy');
  assert.equal(status.configured, false);
  assert.equal(status.connected, false);
  assert.equal(status.relay.status, 'unavailable');
  assert.equal(status.capabilities.generic_proxy, false);
  assert.equal(status.capabilities.high_risk_remote_actions, false);
});

test('buildRemoteStatus re-throws non-write-lock errors (no silent swallowing)', () => {
  const fakeDb = { exec() { throw new Error('unexpected schema error'); } };
  assert.throws(() => remoteStore.buildRemoteStatus(fakeDb), /unexpected schema error/);
});

test('remote protocol executes low-risk session messages and deduplicates by message id', async () => {
  const { db, dir } = initTempDb();
  try {
    const sent = [];
    const auth = {
      authenticated: true,
      isLoopback: false,
      deviceId: 'device_test',
      scopes: new Set(['read', 'respond']),
      stepUpFresh: false,
    };
    const msg = message('session.send_message', { session_id: 's1', text: 'continue' }, { id: 'msg_once' });
    const first = await remoteProtocol.handleRemoteMessage(db, msg, {
      auth,
      handlers: {
        sendSessionMessage: (sessionId, text, rawBody, rawMessage) => {
          sent.push({ sessionId, text, messageId: rawMessage.id, body: rawBody });
          return { ok: true, delivered: true };
        },
      },
    });
    const second = await remoteProtocol.handleRemoteMessage(db, msg, {
      auth,
      handlers: {
        sendSessionMessage: () => {
          throw new Error('should not execute duplicate');
        },
      },
    });

    assert.equal(first.ok, true);
    assert.deepEqual(sent, [{ sessionId: 's1', text: 'continue', messageId: 'msg_once', body: { session_id: 's1', text: 'continue' } }]);
    assert.equal(second.ok, true);
    assert.equal(second.duplicate, true);
    assert.equal(sent.length, 1);
  } finally {
    closeTempDb(dir);
  }
});

test('remote store records submission status without duplicating full prompt text', () => {
  const { db, dir } = initTempDb();
  try {
    const prompt = 'Please run the full phone acceptance check and confirm Codex sees it.';
    const row = remoteStore.upsertRemoteSubmission(db, {
      messageId: 'msg_submission',
      sessionId: 's1',
      deviceId: 'device_test',
      messageType: 'session.send_message',
      text: prompt,
      status: 'observing',
      result: { reason: 'enter_sent' },
    });
    assert.equal(row.message_id, 'msg_submission');
    assert.equal(row.session_id, 's1');
    assert.equal(row.status, 'observing');
    assert.equal(row.text_hash, remoteStore.submissionTextHash(prompt));
    assert.equal(row.text_preview, prompt);
    assert.equal(row.result.reason, 'enter_sent');

    const accepted = remoteStore.updateRemoteSubmission(db, 'msg_submission', {
      status: 'durable_user_message_seen',
      result: { reason: 'prompt_index_match' },
      acceptedAt: 12345,
    });
    assert.equal(accepted.status, 'durable_user_message_seen');
    assert.equal(accepted.accepted_at, 12345);
    assert.deepEqual(remoteStore.listRemoteSubmissions(db, { sessionId: 's1' }).map((item) => item.message_id), ['msg_submission']);
  } finally {
    closeTempDb(dir);
  }
});

test('orphaned non-terminal submissions expire once after the restart budget', () => {
  const { db, dir } = initTempDb();
  try {
    const now = 100_000;
    remoteStore.upsertRemoteSubmission(db, {
      messageId: 'orphan-1', sessionId: 'session-1', messageType: 'web.submit_prompt',
      text: 'private prompt', status: 'observing', createdAt: 1,
    }, 1);
    remoteStore.upsertRemoteSubmission(db, {
      messageId: 'sent-1', sessionId: 'session-1', messageType: 'web.submit_prompt',
      text: 'done', status: 'durable_user_message_seen', createdAt: 1,
    }, 1);
    const expired = remoteStore.expireOrphanedSubmissions(db, { nowMs: now, olderThanMs: 45_000 });
    assert.equal(expired.length, 1);
    assert.equal(expired[0].message_id, 'orphan-1');
    assert.equal(expired[0].status, 'needs_attention');
    assert.equal(expired[0].last_error, 'orphaned_restart');
    assert.deepEqual(remoteStore.expireOrphanedSubmissions(db, { nowMs: now + 1, olderThanMs: 45_000 }), []);
    assert.equal(remoteStore.getRemoteSubmission(db, 'sent-1').status, 'durable_user_message_seen');
  } finally {
    closeTempDb(dir);
  }
});

test('remote submission idempotency rejects key reuse with different payload identity', () => {
  const existing = {
    session_id: 'session-a',
    message_type: 'web.submit_prompt',
    text_hash: remoteStore.submissionTextHash('same prompt'),
  };
  assert.equal(remoteStore.remoteSubmissionConflict(existing, {
    sessionId: 'session-a', messageType: 'web.submit_prompt', text: 'same prompt',
  }), '');
  assert.equal(remoteStore.remoteSubmissionConflict(existing, {
    sessionId: 'session-b', messageType: 'web.submit_prompt', text: 'same prompt',
  }), 'session_mismatch');
  assert.equal(remoteStore.remoteSubmissionConflict(existing, {
    sessionId: 'session-a', messageType: 'web.submit_prompt', text: 'changed prompt',
  }), 'payload_mismatch');
  assert.equal(remoteStore.remoteSubmissionConflict(existing, {
    sessionId: 'session-a', messageType: 'session.send_message', text: 'same prompt',
  }), 'message_type_mismatch');
});

test('remote protocol forwards Memda attachments through typed messages', async () => {
  const { db, dir } = initTempDb();
  try {
    const sent = [];
    const auth = {
      authenticated: true,
      isLoopback: false,
      deviceId: 'device_test',
      scopes: new Set(['read', 'respond']),
      stepUpFresh: false,
    };
    const body = {
      session_id: 'memda1',
      text: 'Review the attached screenshot.',
      model_id: 'kimi-k2.6',
      model_provider: 'moonshot',
      model_registry_id: 'moonshot-default:kimi-k2.6',
      modelPinned: true,
      allowProviderFallback: false,
      attachments: [{
        kind: 'image',
        filename: 'phone-shot.png',
        path: '/tmp/ctm-mobile/phone-shot.png',
        mimeType: 'image/png',
      }],
    };
    const result = await remoteProtocol.handleRemoteMessage(db, message('memda.send_message', body), {
      auth,
      handlers: {
        sendMemdaMessage: (sessionId, text, rawBody) => {
          sent.push({
            sessionId,
            text,
            model_id: rawBody.model_id,
            model_provider: rawBody.model_provider,
            model_registry_id: rawBody.model_registry_id,
            modelPinned: rawBody.modelPinned,
            allowProviderFallback: rawBody.allowProviderFallback,
            attachments: rawBody.attachments,
          });
          return { ok: true, delivered: true };
        },
      },
    });

    assert.equal(result.ok, true);
    assert.deepEqual(sent, [{
      sessionId: 'memda1',
      text: 'Review the attached screenshot.',
      model_id: 'kimi-k2.6',
      model_provider: 'moonshot',
      model_registry_id: 'moonshot-default:kimi-k2.6',
      modelPinned: true,
      allowProviderFallback: false,
      attachments: body.attachments,
    }]);
  } finally {
    closeTempDb(dir);
  }
});

test('remote protocol supports session-scoped Memda model selection', async () => {
  const { db, dir } = initTempDb();
  try {
    const saved = [];
    const auth = {
      authenticated: true,
      isLoopback: false,
      deviceId: 'device_test',
      scopes: new Set(['read', 'respond']),
      stepUpFresh: false,
    };
    const body = {
      session_id: 'memda1',
      model_id: 'kimi-k2.6',
      model_provider: 'moonshot',
      model_registry_id: 'moonshot-default:kimi-k2.6',
      model_provider_id: 'moonshot-default',
      scope: 'session',
      pinned: true,
    };
    const result = await remoteProtocol.handleRemoteMessage(db, message('memda.set_model', body), {
      auth,
      handlers: {
        setMemdaModel: (sessionId, rawBody) => {
          saved.push({ sessionId, rawBody });
          return { ok: true, delivered: true };
        },
      },
    });

    assert.equal(result.ok, true);
    assert.deepEqual(saved, [{ sessionId: 'memda1', rawBody: body }]);
  } finally {
    closeTempDb(dir);
  }
});

test('remote protocol sends typed Escape cancel actions without exposing generic key input', async () => {
  const { db, dir } = initTempDb();
  try {
    const canceled = [];
    const auth = {
      authenticated: true,
      isLoopback: false,
      deviceId: 'device_test',
      scopes: new Set(['read', 'respond']),
      stepUpFresh: false,
    };
    const outerMessage = message('session.cancel_stream', { session_id: 's1' });
    const result = await remoteProtocol.handleRemoteMessage(db, outerMessage, {
      auth,
      handlers: {
        // The handler needs the outer message (for message.id) to record an
        // attributable diagnostic on the CTM side — assert it's threaded through,
        // not just the body, so the cancel path stays as attributable as the
        // sibling remote-approval-deny path.
        cancelSessionStream: (sessionId, body, rawMessage) => {
          canceled.push({ sessionId, body, messageId: rawMessage.id });
          return { ok: true, delivered: true, key: 'escape' };
        },
      },
    });

    assert.equal(result.ok, true);
    assert.equal(result.result.key, 'escape');
    assert.deepEqual(canceled, [{ sessionId: 's1', body: { session_id: 's1' }, messageId: outerMessage.id }]);
  } finally {
    closeTempDb(dir);
  }
});

test('remote protocol submits the current terminal input without retyping text', async () => {
  const { db, dir } = initTempDb();
  try {
    const submitted = [];
    const auth = {
      authenticated: true,
      isLoopback: false,
      deviceId: 'device_test',
      scopes: new Set(['read', 'respond']),
      stepUpFresh: false,
    };
    const result = await remoteProtocol.handleRemoteMessage(db, message('session.submit_input', { session_id: 's1' }), {
      auth,
      handlers: {
        submitSessionInput: (sessionId, body, rawMessage) => {
          submitted.push({ sessionId, body, messageId: rawMessage.id });
          return { ok: true, delivered: true, submitted: true, key: 'enter' };
        },
        sendSessionMessage: () => {
          throw new Error('submit_input must not retype terminal text');
        },
      },
    });

    assert.equal(result.ok, true);
    assert.equal(result.result.key, 'enter');
    assert.deepEqual(submitted.map((item) => item.sessionId), ['s1']);
    assert.deepEqual(submitted[0].body, { session_id: 's1' });
  } finally {
    closeTempDb(dir);
  }
});

test('remote protocol sends typed prompt-history navigation without exposing generic key input', async () => {
  const { db, dir } = initTempDb();
  try {
    const navigated = [];
    const auth = {
      authenticated: true,
      isLoopback: false,
      deviceId: 'device_test',
      scopes: new Set(['read', 'respond']),
      stepUpFresh: false,
    };
    const result = await remoteProtocol.handleRemoteMessage(db, message('session.prompt_history', { session_id: 's1', direction: 'previous' }), {
      auth,
      handlers: {
        navigatePromptHistory: (sessionId, direction) => {
          navigated.push({ sessionId, direction });
          return { ok: true, delivered: true, key: direction === 'previous' ? 'arrow_up' : 'arrow_down' };
        },
      },
    });
    const invalid = await remoteProtocol.handleRemoteMessage(db, message('session.prompt_history', { session_id: 's1', direction: 'home' }), {
      auth,
      handlers: {
        navigatePromptHistory: () => {
          throw new Error('should not execute invalid direction');
        },
      },
    });

    assert.equal(result.ok, true);
    assert.equal(result.result.key, 'arrow_up');
    assert.deepEqual(navigated, [{ sessionId: 's1', direction: 'previous' }]);
    assert.equal(invalid.ok, false);
    assert.equal(invalid.result.error, 'invalid_prompt_history_direction');
  } finally {
    closeTempDb(dir);
  }
});

test('remote protocol routes session.select_choice to the selectChoice handler with the option body', async () => {
  const { db, dir } = initTempDb();
  try {
    const calls = [];
    const auth = {
      authenticated: true,
      isLoopback: false,
      deviceId: 'device_test',
      scopes: new Set(['read', 'respond']),
      stepUpFresh: false,
    };
    const result = await remoteProtocol.handleRemoteMessage(
      db,
      message('session.select_choice', { session_id: 's1', value: '3', label: 'Both', fingerprint: 'abc123' }),
      {
        auth,
        handlers: {
          selectChoice: (sessionId, body) => {
            calls.push({ sessionId, body });
            return { ok: true, delivered: true, value: body.value, strategy: 'arrows' };
          },
        },
      },
    );
    assert.equal(result.ok, true);
    assert.equal(result.result.value, '3');
    assert.equal(result.result.strategy, 'arrows');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].sessionId, 's1');
    assert.equal(calls[0].body.label, 'Both');
    assert.equal(calls[0].body.fingerprint, 'abc123');

    const submitResult = await remoteProtocol.handleRemoteMessage(
      db,
      message('session.select_choice', { session_id: 's1', submit: true, fingerprint: 'abc123' }),
      {
        auth,
        handlers: {
          selectChoice: (sessionId, body) => {
            calls.push({ sessionId, body });
            return { ok: true, delivered: true, submitted: body.submit === true };
          },
        },
      },
    );
    assert.equal(submitResult.ok, true);
    assert.equal(submitResult.result.submitted, true);
    assert.equal(calls.length, 2);
    assert.equal(calls[1].sessionId, 's1');
    assert.equal(calls[1].body.submit, true);
    assert.equal(calls[1].body.fingerprint, 'abc123');

    // No step-up is required: selections are low-friction like a reply, not a
    // high-risk approval.
    const missingHandler = await remoteProtocol.handleRemoteMessage(
      db,
      message('session.select_choice', { session_id: 's1', value: '1' }),
      { auth, handlers: {} },
    );
    assert.equal(missingHandler.ok, false);
    assert.equal(missingHandler.result.error, 'handler_missing');
  } finally {
    closeTempDb(dir);
  }
});

test('remote protocol rejects stale, mismatched, and high-risk messages before handlers run', async () => {
  const { db, dir } = initTempDb();
  try {
    const auth = {
      authenticated: true,
      isLoopback: false,
      deviceId: 'device_test',
      scopes: new Set(['read', 'respond']),
      stepUpFresh: false,
    };
    const stale = await remoteProtocol.handleRemoteMessage(db, {
      ...message('sessions.list'),
      created_at: new Date(Date.now() - 10 * 60 * 1000).toISOString(),
    }, { auth });
    assert.equal(stale.error, 'message_replay_window_expired');

    const mismatch = await remoteProtocol.handleRemoteMessage(db, message('sessions.list', {}, { device_id: 'other_device' }), { auth });
    assert.equal(mismatch.error, 'device_mismatch');

    const activate = await remoteProtocol.handleRemoteMessage(db, message('session.activate', { session_id: 's1' }), {
      auth: { ...auth, scopes: new Set(['read', 'respond', 'create']) },
      handlers: {
        activateSession: (sessionId, body) => ({ ok: true, status: 'activating', sessionId, body }),
      },
    });
    assert.equal(activate.ok, true);
    assert.equal(activate.result.status, 'activating');
    assert.equal(activate.result.sessionId, 's1');

    // approval.respond is paired-device + scope gated; no fresh step-up needed.
    const approve = await remoteProtocol.handleRemoteMessage(db, message('approval.respond', { session_id: 's1', decision: 'approve' }), {
      auth: { ...auth, isLoopback: false, stepUpFresh: false, scopes: new Set(['read', 'respond']) },
      handlers: {
        respondApproval: () => ({ ok: true, delivered: true }),
      },
    });
    assert.equal(approve.ok, true);
    assert.equal(approve.result.delivered, true);

    // The same message without the respond scope is refused before the handler runs.
    let approveHandlerRan = false;
    const noScope = await remoteProtocol.handleRemoteMessage(db, message('approval.respond', { session_id: 's1', decision: 'approve' }), {
      auth: { ...auth, isLoopback: false, stepUpFresh: false, scopes: new Set(['read']) },
      handlers: {
        respondApproval: () => { approveHandlerRan = true; return { ok: true }; },
      },
    });
    assert.equal(noScope.error, 'insufficient_scope');
    assert.equal(approveHandlerRan, false);
  } finally {
    closeTempDb(dir);
  }
});

test('remote protocol dispatches the finite owner envelope without phone authority or step-up', async () => {
  const { db, dir } = initTempDb();
  const owner = {
    authenticated: true,
    isLoopback: false,
    source: 'microsoft-owner-session',
    principal: { kind: 'owner' },
    ownerSessionId: 'owner-session-1',
    ownerGeneration: 0,
    scopes: new Set(['read', 'respond', 'create']),
    stepUpFresh: false,
  };
  const cases = [
    ['instance.status', 'instanceStatus', {}], ['sessions.list', 'listSessions', {}],
    ['sessions.get', 'getSession', { session_id: 's1' }], ['memda.status', 'memdaStatus', {}],
    ['session.send_message', 'sendSessionMessage', { session_id: 's1', text: 'hi' }],
    ['session.activate', 'activateSession', { session_id: 's1' }],
    ['session.submit_input', 'submitSessionInput', { session_id: 's1', text: 'hi' }],
    ['session.cancel_stream', 'cancelSessionStream', { session_id: 's1' }],
    ['session.prompt_history', 'navigatePromptHistory', { session_id: 's1', direction: 'previous' }],
    ['session.select_choice', 'selectChoice', { session_id: 's1', choice: 'a' }],
    ['memda.send_message', 'sendMemdaMessage', { session_id: 's1', text: 'hi' }],
    ['memda.set_model', 'setMemdaModel', { session_id: 's1', model: 'm1' }],
    ['approval.respond', 'respondApproval', { session_id: 's1', decision: 'approve' }],
  ];
  try {
    for (const [type, handlerName, body] of cases) {
      let dispatched = 0;
      const handlers = { [handlerName]: () => { dispatched += 1; return { ok: true }; } };
      const envelope = { ...message(type, body), device_id: '' };
      const result = await remoteProtocol.handleRemoteMessage(db, envelope, { auth: owner, handlers });
      assert.equal(result.ok, true, `${type}: ${JSON.stringify(result)}`);
      assert.equal(dispatched, 1, `${type} reaches its real dispatch callback`);
    }
  } finally {
    closeTempDb(dir);
  }
});

test('remote protocol denies malformed owner contexts and closed envelope types before receipts or dispatch', async () => {
  const { db, dir } = initTempDb();
  const base = {
    authenticated: true,
    isLoopback: false,
    source: 'microsoft-owner-session',
    principal: { kind: 'owner' },
    ownerSessionId: 'owner-session-1',
    ownerGeneration: 0,
    scopes: new Set(['read', 'respond', 'create']),
    stepUpFresh: false,
  };
  try {
    const denied = [
      ['disabled', message('session.kill', { session_id: 's1' }), base],
      ['unknown', message('future.owner.action', {}), base],
      ['missing scope', message('approval.respond', { session_id: 's1', decision: 'approve' }), { ...base, scopes: new Set(['read']) }],
      ['malformed source marker', message('approval.respond', { session_id: 's1', decision: 'approve' }), { ...base, source: 'bearer-token', deviceId: 'device_test', stepUpFresh: true }],
      ['malformed principal marker', message('approval.respond', { session_id: 's1', decision: 'approve' }), { ...base, principal: { kind: 'device' }, deviceId: 'device_test', stepUpFresh: true }],
      ['stamped device mismatch', message('approval.respond', { session_id: 's1', decision: 'approve' }, { device_id: 'forged' }), { ...base, deviceId: 'trusted_device' }],
    ];
    for (const [label, envelope, auth] of denied) {
      let receiptReads = 0;
      let dispatches = 0;
      const result = await remoteProtocol.handleRemoteMessage(db, envelope, {
        auth,
        lookupIdempotentResult: async () => { receiptReads += 1; return null; },
        handlers: new Proxy({}, { get: () => () => { dispatches += 1; return { ok: true }; } }),
      });
      assert.equal(result.ok, false, label);
      assert.equal(receiptReads, 0, `${label}: private receipt reader not called`);
      assert.equal(dispatches, 0, `${label}: no action dispatch`);
    }
  } finally {
    closeTempDb(dir);
  }
});

test('remote protocol authorizes the current request before consulting either receipt lookup', async () => {
  const { db, dir } = initTempDb();
  const originalGetIdempotentResult = remoteStore.getIdempotentResult;
  let directLookupCount = 0;
  remoteStore.getIdempotentResult = (...args) => {
    directLookupCount += 1;
    return originalGetIdempotentResult(...args);
  };
  try {
    const privateReceipt = { ok: true, type: 'sessions.list', result: { private: 'cached' } };
    const cases = [
      ['unauthorized', { authenticated: false, isLoopback: false, deviceId: 'device_test', scopes: ['read'] }, 'sessions.list'],
      ['missing device', { authenticated: true, isLoopback: false, scopes: ['read'] }, 'sessions.list'],
      ['wrong device', { authenticated: true, isLoopback: false, deviceId: 'different', scopes: ['read'] }, 'sessions.list'],
      ['insufficient scope', { authenticated: true, isLoopback: false, deviceId: 'device_test', scopes: ['respond'] }, 'sessions.list'],
      // session.kill is a DISABLED type: an admin WITH and WITHOUT a fresh step-up both hit its own enable flag.
      ['admin without step-up on a disabled type', { authenticated: true, isLoopback: false, deviceId: 'device_test', scopes: ['admin'], stepUpFresh: false }, 'session.kill'],
      ['disabled action', { authenticated: true, isLoopback: false, deviceId: 'device_test', scopes: ['admin'], stepUpFresh: true }, 'session.kill'],
    ];
    for (const [label, auth, type] of cases) {
      const msg = message(type, {}, { id: `denied-${label.replaceAll(' ', '-')}` });
      remoteStore.storeIdempotentResult(db, msg, privateReceipt);
      let lookupCount = 0;
      let dispatchCount = 0;
      const handlers = new Proxy({}, {
        get: () => () => { dispatchCount += 1; return { ok: true }; },
      });
      const result = await remoteProtocol.handleRemoteMessage(db, msg, {
        auth,
        lookupIdempotentResult: async () => { lookupCount += 1; return { result: privateReceipt }; },
        handlers,
      });
      assert.equal(result.ok, false, label);
      assert.notEqual(result.result?.private, 'cached', label);
      assert.equal(lookupCount, 0, `${label}: injected lookup must not run`);
      assert.equal(dispatchCount, 0, `${label}: dispatch must not run`);
      assert.equal(directLookupCount, 0, `${label}: direct-store lookup must not run`);
      const audit = remoteStore.listAudit(db, { limit: 500 }).find((row) =>
        row.action === type && row.metadata?.message_id === msg.id);
      assert.ok(audit, `${label}: audit row for the exact current message exists`);
      assert.equal(audit.result, result.error, `${label}: denial audit retained`);
      assert.doesNotMatch(JSON.stringify(audit), /cached/, `${label}: audit excludes cached result`);

      const fallback = await remoteProtocol.handleRemoteMessage(db, msg, {
        auth,
        handlers,
      });
      assert.equal(fallback.error, result.error, `${label}: direct-store path still authorizes`);
      assert.notEqual(fallback.result?.private, 'cached', `${label}: direct-store path excludes cached result`);
      assert.equal(dispatchCount, 0, `${label}: direct-store dispatch must not run`);
      assert.equal(directLookupCount, 0, `${label}: direct-store lookup must not run`);
    }
  } finally {
    remoteStore.getIdempotentResult = originalGetIdempotentResult;
    closeTempDb(dir);
  }
});

test('bindTrustedEnvelope validates trusted identity and rejects every conflicting alias without mutation', () => {
  const raw = { id: 'bind-1', type: 'instance.status', account_id: 'acct', instance_id: 'inst', device_id: 'dev', body: {} };
  const original = structuredClone(raw);
  assert.deepEqual(remoteProtocol.bindTrustedEnvelope(raw, { accountId: 'acct', instanceId: 'inst', deviceId: 'dev' }), {
    ok: true,
    message: { ...raw },
  });
  assert.deepEqual(raw, original);
  assert.deepEqual(remoteProtocol.bindTrustedEnvelope({ id: 'legacy', type: 'instance.status' }, { accountId: 'acct', instanceId: 'inst', deviceId: '' }), {
    ok: true,
    message: { id: 'legacy', type: 'instance.status', account_id: 'acct', instance_id: 'inst', device_id: '' },
  });
  for (const conflict of [
    { account_id: 'evil' }, { accountId: 'evil' },
    { instance_id: 'evil' }, { instanceId: 'evil' },
    { device_id: 'evil' }, { deviceId: 'evil' },
    { account_id: 'acct', accountId: 'evil' }, { instance_id: 'inst', instanceId: 'evil' }, { device_id: 'dev', deviceId: 'evil' },
  ]) {
    const result = remoteProtocol.bindTrustedEnvelope({ ...raw, ...conflict }, { accountId: 'acct', instanceId: 'inst', deviceId: 'dev' });
    assert.equal(result.error, 'trusted_target_mismatch');
    assert.doesNotMatch(JSON.stringify(result), /evil/);
  }
  for (const [key, value] of [
    ['account_id', { toString: null }], ['accountId', []],
    ['instance_id', false], ['instanceId', 7],
    ['device_id', { nested: 'private' }], ['deviceId', ['private']],
  ]) {
    const result = remoteProtocol.bindTrustedEnvelope({ ...raw, [key]: value }, { accountId: 'acct', instanceId: 'inst', deviceId: 'dev' });
    assert.equal(result.error, 'trusted_target_mismatch', `${key} must be a static mismatch`);
    assert.doesNotMatch(JSON.stringify(result), /private|nested|toString/);
  }
  for (const trusted of [{ accountId: '', instanceId: 'inst', deviceId: '' }, { accountId: 'acct', instanceId: null, deviceId: '' }]) {
    assert.equal(remoteProtocol.bindTrustedEnvelope({}, trusted).error, 'trusted_target_unavailable');
  }
});

test('real remote message ingress binds target fields to local authority', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-remote-ingress-'));
  const server = await startServer({ dataDir, readyTimeoutMs: hangGuardMsFor() });
  t.after(async () => {
    await server.stop();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  const statusResponse = await testFetch(`${server.url}/api/remote/status`);
  const status = await statusResponse.json();
  assert.equal(statusResponse.status, 200);
  const baseMessage = { id: 'wire-honest', type: 'instance.status', version: 1, created_at: new Date().toISOString(), body: {} };
  async function post(message) {
    const response = await testFetch(`${server.url}/api/remote/messages`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ message }),
    });
    return { status: response.status, json: await response.json() };
  }
  const honest = await post(baseMessage);
  assert.equal(honest.status, 200, JSON.stringify(honest.json));
  assert.equal(honest.json.ok, true);
  const missing = await post({ ...baseMessage, id: 'wire-missing-target' });
  assert.equal(missing.status, 200, JSON.stringify(missing.json));
  for (const forged of [
    { instance_id: 'other' }, { account_id: 'other' }, { instanceId: 'other' }, { accountId: 'other' },
    { instance_id: status.instance.id, instanceId: 'other' },
  ]) {
    const response = await post({ ...baseMessage, id: `wire-forged-${Object.keys(forged).join('-')}`, ...forged });
    assert.equal(response.status, 400, JSON.stringify(response.json));
    assert.equal(response.json.error, 'trusted_target_mismatch');
    assert.doesNotMatch(JSON.stringify(response.json), /other/);
  }
  const matching = await post({ ...baseMessage, id: 'wire-matching-target', account_id: status.instance.relay_account_id || 'local', instance_id: status.instance.id });
  assert.equal(matching.status, 200, JSON.stringify(matching.json));
  assert.equal(matching.json.ok, true);
});

test('real HTTP command receipts are isolated by authenticated principal and conflict on same-principal body changes', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-remote-command-http-'));
  const phaseMilestones = [];
  const markPhase = (phase) => {
    phaseMilestones.push(phase);
    process.stderr.write(`[remote-relay-http-fixture] ${phase}\n`);
  };
  const setupDb = tempDb.cloneDb(dataDir, { name: 'task-manager.db', dbModule });
  mobileAuthStore.ensureMobileAuthSchema(setupDb);
  remoteStore.ensureRemoteRelaySchema(setupDb);
  remoteStore.getOrCreateInstance(setupDb, { id: 'legacy-target-instance', relayAccountId: 'persisted-A' });
  const stepUpByToken = new Map();
  function issuePairedToken(label, host, scopes = ['read', 'respond'], withStepUp = false) {
    const claim = mobileAuthStore.createDeviceClaim(setupDb, {
      label,
      scopes,
      origin: `https://${host}.fixture.invalid`,
    });
    const finished = mobileAuthStore.finishDeviceClaim(setupDb, {
      claimId: claim.id,
      secret: claim.secret,
      rpId: `${host}.fixture.invalid`,
      origin: `https://${host}.fixture.invalid`,
      credential: { id: `credential-${label.toLowerCase()}`, publicKey: Buffer.from('fixture-public-key') },
      userAgent: `Remote command ${label} fixture`,
    });
    if (withStepUp) {
      stepUpByToken.set(finished.token, mobileAuthStore.createStepUpSession(setupDb, finished.device.id).token);
    }
    return finished.token;
  }
  const tokens = {
    alpha: issuePairedToken('Alpha Phone', 'alpha', ['read', 'respond', 'create']),
    carriedAlpha: issuePairedToken('Alpha Carried Phone', 'alpha-carried', ['read', 'respond', 'create']),
    beta: issuePairedToken('Beta Phone', 'beta'),
    admin: issuePairedToken('Admin Phone', 'admin', ['admin']),
    readOnly: issuePairedToken('Read Only Phone', 'read-only', ['read']),
    submitAlpha: issuePairedToken('Alpha Status Phone', 'alpha-status'),
    submitBeta: issuePairedToken('Beta Status Phone', 'beta-status'),
    rootAlpha: issuePairedToken('Alpha Root Submit', 'alpha-root-submit', ['read', 'respond'], true),
    rootBeta: issuePairedToken('Beta Root Submit', 'beta-root-submit', ['read', 'respond'], true),
    target: issuePairedToken('Relay Target Phone', 'relay-target'),
    envelope: issuePairedToken('Envelope Compatibility Phone', 'envelope'),
    invalidEnvelope: issuePairedToken('Invalid Envelope Phone', 'invalid-envelope'),
    reservedEnvelope: issuePairedToken('Reserved Envelope Phone', 'reserved-envelope'),
  };
  markPhase('tokens-issued');
  dbModule.closeDb({ checkpointMode: 'NONE' });
  const fixtureInstanceId = 'remote-relay-carried-' + process.pid;
  markPhase('server-start');
  const server = await startServer({ dataDir, readyTimeoutMs: hangGuardMsFor(), env: {
    CTM_AUTH_TRUST_TEST_REMOTE_HEADER: '1',
    MEMDA_RELAY_ACCOUNT_ID: 'env-B',
    CTM_INSTANCE_TAG: fixtureInstanceId,
  } });
  markPhase('server-ready');
  function fixtureTablePath(tableName) {
    const base = path.join(dataDir, 'task-manager.db');
    // The paired command fixture writes through the server's base-file handle.
    return resolveTableDbPath(tableName, base, { flipped: false });
  }
  const sockets = [];
  const deviceSockets = new Map();
  t.after(async () => {
    markPhase('cleanup-start');
    for (const socket of sockets) {
      if (socket.readyState !== WebSocket.CLOSED) socket.close();
    }
    const closeResults = await Promise.all(sockets.map(async (socket) => {
      if (socket.readyState === WebSocket.CLOSED) return true;
      try {
        await waitFor(() => socket.readyState === WebSocket.CLOSED, {
          intervalMs: 25, label: 'fixture websocket close',
        });
        return true;
      } catch { return false; }
    }));
    let stopFailed = false;
    try { await server.stop(); } catch { stopFailed = true; }
    closeTempDb(dataDir);
    markPhase('cleanup-finished');
    if (stopFailed || closeResults.includes(false)) {
      throw new Error(`fixture cleanup failed; phases=${JSON.stringify(phaseMilestones)}`);
    }
  });

  async function waitForFixturePhase(phase, condition, options, failureDiagnostics = null) {
    try {
      const value = await waitFor(condition, options);
      markPhase(phase);
      return value;
    } catch {
      let diagnostics = null;
      try { diagnostics = typeof failureDiagnostics === 'function' ? failureDiagnostics() : null; }
      catch { diagnostics = 'diagnostic-unavailable'; }
      assert.fail(`fixture phase ${phase} not reached; diagnostics=${JSON.stringify({ phases: phaseMilestones, state: diagnostics })}`);
    }
  }

  async function fetchFixture(url, options = {}) {
    try {
      return await testFetch(url, { ...options, signal: AbortSignal.timeout(30_000) });
    } catch {
      throw new Error(`fixture HTTP request failed; phases=${JSON.stringify(phaseMilestones)}`);
    }
  }

  async function post(token, marker, options = {}) {
    const response = await fetchFixture(`${server.url}/api/remote/messages`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${token}`,
        'x-ctm-test-remote': '1',
      },
      body: JSON.stringify({ message: {
        id: options.id || 'same-public-command-id',
        type: options.type || 'instance.status',
        version: 1,
        created_at: new Date().toISOString(),
        body: options.body || { marker },
        ...(options.hints || {}),
      } }),
    });
    return { status: response.status, json: await response.json() };
  }
  async function postEnvelope(token, message, { wrapped = false } = {}) {
    const response = await fetchFixture(`${server.url}/api/remote/messages`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${token}`,
        'x-ctm-test-remote': '1',
      },
      body: JSON.stringify(wrapped ? { message } : message),
    });
    return { status: response.status, json: await response.json() };
  }

  const statusResponse = await fetchFixture(`${server.url}/api/remote/status`, {
    headers: { authorization: `Bearer ${tokens.target}`, 'x-ctm-test-remote': '1' },
  });
  const advertised = await statusResponse.json();
  assert.equal(statusResponse.status, 200);
  assert.equal(advertised.instance.relay_account_id, 'persisted-A');
  assert.equal(advertised.instance.id, 'legacy-target-instance');
  const honestTarget = await post(tokens.target, '', {
    id: 'persisted-target-hint',
    hints: { account_id: advertised.instance.relay_account_id, instance_id: advertised.instance.id },
  });
  assert.equal(honestTarget.status, 200, JSON.stringify(honestTarget.json));
  const environmentTarget = await post(tokens.target, '', {
    id: 'environment-target-hint',
    hints: { account_id: 'env-B', instance_id: advertised.instance.id },
  });
  assert.equal(environmentTarget.status, 400);
  assert.equal(environmentTarget.json.error, 'trusted_target_mismatch');

  markPhase('paired-message-cases-start');
  const compatibilityCreatedAt = new Date().toISOString();
  const compatibilityCommand = {
    id: 'compat-normalized-command', type: 'instance.status',
    created_at: compatibilityCreatedAt, body: { marker: 'legacy-compatible' },
  };
  const numericVersionControl = await postEnvelope(tokens.envelope, {
    ...compatibilityCommand, id: 'compat-numeric-control', version: 1,
  });
  assert.equal(numericVersionControl.status, 200, JSON.stringify(numericVersionControl.json));
  assert.equal(numericVersionControl.json.ok, true);
  const missingVersion = await postEnvelope(tokens.envelope, compatibilityCommand);
  assert.equal(missingVersion.status, 200, JSON.stringify(missingVersion.json));
  assert.equal(missingVersion.json.ok, true);
  const stringVersion = await postEnvelope(tokens.envelope, { ...compatibilityCommand, version: '1' }, { wrapped: true });
  assert.equal(stringVersion.status, 200, JSON.stringify(stringVersion.json));
  assert.equal(stringVersion.json.ok, true);
  const numericVersionReplay = await postEnvelope(tokens.envelope, { ...compatibilityCommand, version: 1 });
  assert.equal(numericVersionReplay.status, 200, JSON.stringify(numericVersionReplay.json));
  assert.equal(numericVersionReplay.json.duplicate, true);

  const invalidWireMessages = [
    { ...compatibilityCommand, id: 'invalid-version-two', version: 2 },
    { ...compatibilityCommand, id: 'invalid-unknown-type', type: 'private.internal', version: 1 },
    { ...compatibilityCommand, id: 'invalid-expired-time', version: 1, created_at: '2000-01-01T00:00:00.000Z' },
    { type: 'instance.status', version: 1, created_at: compatibilityCreatedAt, body: {} },
    null,
  ];
  for (const [index, message] of invalidWireMessages.entries()) {
    const response = await postEnvelope(tokens.invalidEnvelope, message);
    assert.equal(response.status, 400, JSON.stringify(response.json));
    const expectedCodes = [
      'unsupported_message_version', 'unknown_message_type', 'message_replay_window_expired',
      'invalid_message_id', 'invalid_message_id',
    ];
    assert.equal(response.json.code, expectedCodes[index]);
  }
  const arrayReservedId = await postEnvelope(tokens.reservedEnvelope, {
    ...compatibilityCommand, id: [`remote-v2:${'e'.repeat(64)}`], version: 1,
  });
  assert.equal(arrayReservedId.status, 400, JSON.stringify(arrayReservedId.json));
  assert.equal(arrayReservedId.json.code, 'invalid_message_id');
  const compatibilityReceiptDb = new Database(fixtureTablePath('ctm_remote_command_receipts'), {
    readonly: true, fileMustExist: true,
  });
  try {
    const compatibilityRows = compatibilityReceiptDb.prepare(`
      SELECT command_id, receipt_id, state FROM ctm_remote_command_receipts
      WHERE command_id IN (?, ?, ?, ?, ?, ?, ?)
    `).all('compat-normalized-command', 'compat-numeric-control', 'invalid-version-two', 'invalid-unknown-type',
      'invalid-expired-time', 'remote-v2:' + 'e'.repeat(64), '');
    assert.equal(compatibilityRows.length, 2);
    assert.ok(compatibilityRows.some((row) => row.command_id === 'compat-normalized-command'));
    assert.ok(compatibilityRows.some((row) => row.command_id === 'compat-numeric-control'));
    assert.ok(compatibilityRows.every((row) => row.state === 'completed'));
    assert.ok(compatibilityRows.every((row) => row.receipt_id.startsWith('remote-v2:')));
  } finally {
    compatibilityReceiptDb.close();
  }

  const alpha = await post(tokens.alpha, 'previous');
  assert.equal(alpha.status, 200, JSON.stringify(alpha.json));
  assert.equal(Object.hasOwn(alpha.json, 'duplicate'), false);

  const beta = await post(tokens.beta, 'sideways');
  assert.equal(beta.status, 200, JSON.stringify(beta.json));
  assert.equal(Object.hasOwn(beta.json, 'duplicate'), false,
    'another authenticated principal owns an independent receipt for the same public ID');
  const receiptDb = new Database(path.join(dataDir, 'task-manager.db'), { readonly: true, fileMustExist: true });
  try {
    const receipts = receiptDb.prepare(`
      SELECT namespace_hash, command_id, receipt_id, state
      FROM ctm_remote_command_receipts WHERE command_id = ? ORDER BY namespace_hash
    `).all('same-public-command-id');
    assert.equal(receipts.length, 2);
    assert.notEqual(receipts[0].namespace_hash, receipts[1].namespace_hash);
    assert.ok(receipts.every((row) => row.state === 'completed'));
    assert.ok(receipts.every((row) => row.receipt_id.startsWith('remote-v2:')));
  } finally {
    receiptDb.close();
  }

  const alphaConflict = await post(tokens.alpha, 'sideways');
  assert.equal(alphaConflict.status, 409, JSON.stringify(alphaConflict.json));
  assert.equal(alphaConflict.json.code, 'remote_command_conflict');

  const reservedPublicId = `remote-v2:${'f'.repeat(64)}`;
  const reserved = await post(tokens.alpha, '', { id: reservedPublicId });
  assert.equal(reserved.status, 400);
  assert.equal(reserved.json.code, 'invalid_message_id');
  const carried = await post(tokens.alpha, '', {
    id: 'carried-input-guard',
    type: 'session.activate',
    body: { session_id: 'missing-fixture-session', pending_text: 'do not dispatch this raw child input' },
  });
  assert.equal(carried.status, 400);
  assert.equal(carried.json.code, 'invalid_remote_child_id');
  const unknown = await post(tokens.alpha, '', {
    id: 'unknown-action-before-receipt', type: 'session.activate.carried_input',
    body: { session_id: 'missing-fixture-session', pending_text: 'raw internal selector' },
  });
  assert.equal(unknown.status, 400);
  assert.equal(unknown.json.code, 'unknown_message_type');
  const noRespondScope = await post(tokens.readOnly, '', {
    id: 'respond-scope-denial', type: 'session.submit_input', body: { session_id: 'missing-fixture-session' },
  });
  assert.equal(noRespondScope.status, 403);
  assert.equal(noRespondScope.json.error, 'insufficient_scope');
  const disabledAdminAction = await post(tokens.admin, '', {
    id: 'admin-disabled-action', type: 'session.kill', body: { session_id: 'missing-fixture-session' },
  });
  assert.equal(disabledAdminAction.status, 403);
  assert.equal(disabledAdminAction.json.code, 'remote_action_not_enabled',
    'admin scope does not bypass the envelope enable flag for a disabled high-risk action (step-up retired)');
  const guardDb = new Database(path.join(dataDir, 'task-manager.db'), { readonly: true, fileMustExist: true });
  try {
    const guards = guardDb.prepare(`
      SELECT COUNT(*) AS count FROM ctm_remote_command_receipts
      WHERE command_id IN (?, ?, ?, ?, ?)
    `).get(reservedPublicId, 'carried-input-guard', 'unknown-action-before-receipt',
      'respond-scope-denial', 'admin-disabled-action');
    assert.equal(guards.count, 0, 'reserved IDs and scope/action denials occur before durable reservation');
  } finally {
    guardDb.close();
  }

  // This owned Node PTY process is only a terminal lifetime; it cannot consume
  // provider input. Evidence below stops at the accepted job and canonical rows.
  const terminal = new WebSocket(server.url.replace(/^http/u, 'ws'));
  const terminalFrames = [];
  terminal.on('message', (raw) => {
    try { terminalFrames.push(JSON.parse(String(raw))); } catch { /* expected protocol frames */ }
  });
  await new Promise((resolve, reject) => {
    terminal.once('open', resolve);
    terminal.once('error', reject);
  });
  sockets.push(terminal);
  const hello = await waitFor(() => terminalFrames.find((frame) => frame.type === 'hello'), {
    intervalMs: 25, label: 'local PTY fixture hello',
  });
  terminal.send(JSON.stringify({
    type: 'client-info', terminalProtocol: Number(hello.terminalProtocol),
    assetEpoch: String(hello.appVersion?.assetEpoch || ''), surface: 'remote-relay-carried-fixture',
  }));
  const sessionId = 'paired-carried-' + process.pid;
  terminal.send(JSON.stringify({
    type: 'create', id: sessionId, label: 'Paired carried input fixture',
    cmd: process.execPath,
    args: ['-e', "if(process.stdin.isTTY)process.stdin.setRawMode(true);process.stdin.setEncoding('utf8');let input='';const start='\\x1b[200~',end='\\x1b[201~';process.stdout.write(process.stdin.isRaw?'ROOT_RECEIVER_READY_RAW\\n':'ROOT_RECEIVER_READY_COOKED\\n');process.stdin.on('data',chunk=>{input+=chunk;input=input.split(start).join('').split(end).join('');let at;while((at=input.indexOf('\\r'))>=0){const submission=input.slice(0,at);input=input.slice(at+1);process.stdout.write('ROOT_PROMPT_SEEN:'+submission+'<ENTER>\\n')}});setInterval(()=>{},200)"],
    cwd: path.resolve(__dirname, '..'),
  }));
  await waitForFixturePhase('created', () => terminalFrames.find((frame) => frame.type === 'created' && frame.id === sessionId), {
    intervalMs: 25, label: 'owned local PTY session create acknowledgement',
  });
  terminal.send(JSON.stringify({ type: 'subscribe-terminal-tail', id: sessionId }));
  await waitForFixturePhase('tail-init', () => terminalFrames.find((frame) => frame.type === 'terminal-tail' && frame.id === sessionId), {
    intervalMs: 25, label: 'owned local PTY terminal-tail subscription',
  });
  async function postCarried(id, text) {
    return post(tokens.carriedAlpha, '', {
      id, type: 'session.activate',
      body: { session_id: sessionId, pending_text: text, pending_message_id: 'paired-carried-child' },
    });
  }
  async function getCarriedAlphaJson(pathname) {
    const response = await fetchFixture(server.url + pathname, {
      headers: { authorization: 'Bearer ' + tokens.carriedAlpha, 'x-ctm-test-remote': '1' },
    });
    return { status: response.status, json: await response.json() };
  }
  markPhase('carried-start');
  const actualManifestResponse = await getCarriedAlphaJson('/api/instance/manifest');
  assert.equal(actualManifestResponse.status, 200, JSON.stringify(actualManifestResponse.json));
  assert.equal(actualManifestResponse.json.ok, true);
  const actualInstanceId = actualManifestResponse.json.identity?.instanceId;
  assert.equal(typeof actualInstanceId, 'string');
  assert.notEqual(actualInstanceId.trim(), '');
  assert.equal(actualManifestResponse.json.instanceId, actualInstanceId,
    'manifest identity and its canonical top-level instance ID agree');
  const carriedAuthResponse = await getCarriedAlphaJson('/api/auth/me');
  assert.equal(carriedAuthResponse.status, 200, JSON.stringify(carriedAuthResponse.json));
  const carriedDeviceAuth = carriedAuthResponse.json.auth;
  assert.equal(carriedDeviceAuth.authenticated, true);
  assert.equal(carriedDeviceAuth.isLoopback, false);
  assert.equal(carriedDeviceAuth.source, 'device-token');
  assert.ok(carriedDeviceAuth.deviceId);
  const expectedCarriedNamespace = deriveRemoteCommandNamespace(carriedDeviceAuth, actualInstanceId);
  assert.ok(expectedCarriedNamespace, 'actual paired-device auth and manifest identity derive a runtime namespace');
  const carriedText = 'paired alpha carried input exact body';
  const carriedWire = await postCarried('paired-carried-parent-one', carriedText);
  assert.equal(carriedWire.status, 200, JSON.stringify(carriedWire.json));
  assert.equal(carriedWire.json.result?.queued, true, JSON.stringify(carriedWire.json));
  assert.equal(carriedWire.json.result?.submission_id, 'paired-carried-child');
  assert.doesNotMatch(JSON.stringify(carriedWire.json), /remote-v2:/u,
    'the actual paired HTTP runtime projects the private child receipt ID to the public child ID');
  const carriedReplay = await postCarried('paired-carried-parent-one', carriedText);
  assert.equal(carriedReplay.status, 200, JSON.stringify(carriedReplay.json));
  assert.equal(carriedReplay.json.duplicate, true);
  const carriedJoin = await postCarried('paired-carried-parent-two', carriedText);
  assert.equal(carriedJoin.status, 200, JSON.stringify(carriedJoin.json));
  assert.equal(carriedJoin.json.result?.submission_id, 'paired-carried-child');

  const commandDb = new Database(fixtureTablePath('ctm_remote_command_receipts'), {
    readonly: true, fileMustExist: true,
  });
  const submissionDb = new Database(fixtureTablePath('ctm_remote_submissions'), {
    readonly: true, fileMustExist: true,
  });
  let alphaNamespace;
  try {
    const parents = commandDb.prepare('SELECT command_id, receipt_id, namespace_hash, instance_id, action, session_id, state, payload_hash FROM ctm_remote_command_receipts WHERE command_id IN (?, ?) ORDER BY command_id')
      .all('paired-carried-parent-one', 'paired-carried-parent-two');
    assert.equal(parents.length, 2);
    assert.ok(parents.every((row) => row.state === 'completed' && row.action === 'session.activate'));
    assert.ok(parents.every((row) => row.session_id === sessionId));
    assert.equal(parents[0].namespace_hash, parents[1].namespace_hash);
    assert.equal(parents[0].instance_id, parents[1].instance_id);
    assert.equal(parents[0].instance_id, actualInstanceId,
      'SQL receipt identity matches the paired-authenticated instance manifest');
    alphaNamespace = parents[0].namespace_hash;
    assert.equal(alphaNamespace, expectedCarriedNamespace.namespaceHash,
      'SQL namespace equals the one derived from /api/auth/me and /api/instance/manifest');
    for (const parent of parents) {
      assert.equal(parent.payload_hash, remoteCommandStore.remoteCommandPayloadHash({
        session_id: sessionId, pending_text: carriedText, pending_message_id: 'paired-carried-child',
      }));
    }
    const child = commandDb.prepare('SELECT command_id, receipt_id, namespace_hash, instance_id, action, session_id, state, payload_hash FROM ctm_remote_command_receipts WHERE command_id = ?')
      .get('paired-carried-child');
    assert.ok(child);
    assert.equal(child.state, 'completed');
    assert.equal(child.action, 'session.activate.carried_input');
    assert.equal(child.namespace_hash, alphaNamespace);
    assert.equal(child.instance_id, parents[0].instance_id);
    assert.equal(child.session_id, sessionId);
    assert.equal(child.payload_hash, remoteCommandStore.remoteCommandPayloadHash({
      session_id: sessionId, pending_text: carriedText,
    }));
    assert.equal(new Set([...parents.map((row) => row.receipt_id), child.receipt_id]).size, 3);
    const canonicalChild = submissionDb.prepare('SELECT message_id, session_id, message_type, text_hash FROM ctm_remote_submissions WHERE message_id = ?')
      .get(child.receipt_id);
    assert.deepEqual(canonicalChild, {
      message_id: child.receipt_id, session_id: sessionId,
      message_type: 'session.send_message', text_hash: remoteStore.submissionTextHash(carriedText),
    });
  } finally {
    commandDb.close();
    submissionDb.close();
  }
  const changedCarried = await postCarried('paired-carried-parent-three', 'different carried payload');
  assert.equal(changedCarried.status, 409, JSON.stringify(changedCarried.json));
  const afterConflictDb = new Database(fixtureTablePath('ctm_remote_submissions'), {
    readonly: true, fileMustExist: true,
  });
  try {
    assert.equal(afterConflictDb.prepare('SELECT COUNT(*) AS count FROM ctm_remote_submissions WHERE session_id = ?')
      .get(sessionId).count, 1);
  } finally {
    afterConflictDb.close();
  }
  async function listPairedSubmissions(token, query = '') {
    const response = await fetchFixture(server.url + '/api/remote/submissions' + query, {
      headers: { authorization: 'Bearer ' + token, 'x-ctm-test-remote': '1' },
    });
    return { status: response.status, json: await response.json() };
  }
  const alphaCarriedRows = await listPairedSubmissions(tokens.carriedAlpha,
    '?session_id=' + encodeURIComponent(sessionId) + '&namespace_hash=' + 'f'.repeat(64)
      + '&namespace=forged&instance_id=forged-instance&instance=forged-instance');
  const betaCarriedRows = await listPairedSubmissions(tokens.beta, '?session_id=' + encodeURIComponent(sessionId));
  assert.equal(alphaCarriedRows.status, 200, JSON.stringify(alphaCarriedRows.json));
  assert.equal(betaCarriedRows.status, 200, JSON.stringify(betaCarriedRows.json));
  assert.ok(alphaCarriedRows.json.submissions.some((row) => row.message_id === 'paired-carried-child'));
  assert.ok(alphaCarriedRows.json.submissions.some((row) => row.message_id === 'paired-carried-child'
    && row.message_type === 'session.send_message'));
  assert.equal(JSON.stringify(betaCarriedRows.json).includes(carriedText), false,
    'beta cannot observe alpha child row or private preview');
  markPhase('carried-complete');

  async function connectDevice(token) {
    const socket = new WebSocket(server.url.replace(/^http/u, 'ws'), {
      headers: {
        authorization: `Bearer ${token}`,
        origin: server.url,
        'x-ctm-test-remote': '1',
        ...(stepUpByToken.has(token)
          ? { cookie: `ctm_step_up=${encodeURIComponent(stepUpByToken.get(token))}` }
          : {}),
      },
    });
    const frames = [];
    socket.on('message', (raw) => {
      try { frames.push(JSON.parse(String(raw))); } catch { /* expected: non-JSON protocol frame */ }
    });
    await new Promise((resolve, reject) => {
      socket.once('open', resolve);
      socket.once('error', reject);
    });
    sockets.push(socket);
    deviceSockets.set(token, socket);
    return frames;
  }
  async function connectRootSubmitter(token) {
    const frames = await connectDevice(token);
    const socket = deviceSockets.get(token);
    const hello = await waitFor(() => frames.find(frame => frame.type === 'hello'), {
      intervalMs: 25, label: 'Root submitter hello',
    });
    socket.send(JSON.stringify({ type: 'client-info', terminalProtocol: Number(hello.terminalProtocol),
      assetEpoch: String(hello.appVersion?.assetEpoch || ''), surface: 'root-submit-route-fixture' }));
    return { socket, frames };
  }
  const betaFrames = await connectDevice(tokens.submitBeta);
  const alphaFrames = await connectDevice(tokens.submitAlpha);
  const rootAlpha = await connectRootSubmitter(tokens.rootAlpha);
  const rootBeta = await connectRootSubmitter(tokens.rootBeta);
  markPhase('device-ws-open');

  for (const [token, text] of [
    [tokens.submitAlpha, 'alpha-private-submission'],
    [tokens.submitBeta, 'beta-private-submission'],
  ]) {
    const ownFrames = token === tokens.submitAlpha ? alphaFrames : betaFrames;
    const foreignFrames = token === tokens.submitAlpha ? betaFrames : alphaFrames;
    const statusCount = (frames) => frames.filter((frame) => frame.type === 'remote-submission-status'
      && frame.messageId === 'shared-submission-command').length;
    const ownBefore = statusCount(ownFrames);
    const foreignBefore = statusCount(foreignFrames);
    const response = await post(token, '', {
      id: 'shared-submission-command',
      type: 'memda.send_message',
      body: { session_id: 'missing-fixture-memda-session', text },
    });
    assert.equal(response.status, 400, JSON.stringify(response.json));
    assert.equal(response.json.result.error, 'session_not_found');
    await waitFor(() => ownFrames.find((frame) => frame.type === 'remote-submission-status'
      && frame.messageId === 'shared-submission-command') && statusCount(ownFrames) > ownBefore, {
      intervalMs: 25, label: `private status for ${token === tokens.submitAlpha ? 'alpha' : 'beta'}`,
    });
    const ownStatus = ownFrames.find((frame) => frame.type === 'remote-submission-status'
      && frame.messageId === 'shared-submission-command');
    assert.doesNotMatch(JSON.stringify(ownStatus), /remote-v2:/u);
    assert.equal(Object.hasOwn(ownStatus, '_remoteCommand'), false);
    assert.equal(statusCount(foreignFrames), foreignBefore,
    'the other paired device must not receive this principal’s private status');
  }
  markPhase('submission-status-cases-complete');

  function rootAuthHeaders(token) {
    const stepUp = stepUpByToken.get(token);
    return {
      authorization: `Bearer ${token}`,
      'x-ctm-test-remote': '1',
      ...(stepUp ? { cookie: `ctm_step_up=${encodeURIComponent(stepUp)}` } : {}),
    };
  }
  const rootClientMessageId = 'root-same-public-id-two-principals';
  const rootText = 'ROOTTEST_SHARED_PROMPT';
  let alphaRootReply = null;
  const latestRootTerminalTail = () => terminalFrames
    .filter(frame => frame.type === 'terminal-tail' && frame.id === sessionId).at(-1) || null;
  const terminalRootOutput = () => String(latestRootTerminalTail()?.text || '');
  const countRootWrites = () => terminalRootOutput().split(`ROOT_PROMPT_SEEN:${rootText}<ENTER>`).length - 1;
  await waitForFixturePhase('raw-ready', () => terminalRootOutput().includes('ROOT_RECEIVER_READY_RAW'), {
    intervalMs: 25, label: 'actual raw-mode Root PTY receiver ready',
  }, safeRootDeliveryDiagnostics);

  function fixedCode(value) {
    const allowed = new Set([
      'session_not_live', 'session_input_in_flight', 'session_resume_not_ready',
      'session_waiting_for_approval', 'command_deferred_until_idle', 'root_job_unavailable',
      'remote_command_unresolved', 'root_delivery_expired', 'terminal_target_replaced',
      'root_delivery_preflight_unavailable', 'root_delivery_payload_unavailable',
      'root_write_refused', 'root_delivery_failed', 'root_runtime_acceptance_unavailable',
      'submission_record_unconfirmed', 'remote_command_conflict', 'root_job_in_flight',
    ]);
    return allowed.has(value) ? value : 'other';
  }
  function safeRootDeliveryDiagnostics() {
    const commandDb = new Database(fixtureTablePath('ctm_remote_command_receipts'), {
      readonly: true, fileMustExist: true,
    });
    const submissionDb = new Database(fixtureTablePath('ctm_remote_submissions'), {
      readonly: true, fileMustExist: true,
    });
    try {
      const parents = commandDb.prepare(`SELECT receipt_id, namespace_hash, state, reason, result_json
        FROM ctm_remote_command_receipts WHERE command_id = ? AND action = ? AND session_id = ? LIMIT 4`)
        .all(rootClientMessageId, 'web.submit_prompt', sessionId);
      const parentStatuses = new Set(['received', 'observing', 'blocked', 'needs_attention', 'sent',
        'accepted_by_terminal', 'durable_user_message_seen', 'response_started', 'queued_by_agent']);
      const childStates = new Set(['reserved', 'completed', 'unknown']);
      const blockers = new Set(['session_not_live', 'session_input_in_flight', 'session_resume_not_ready',
        'session_waiting_for_approval', 'command_deferred_until_idle']);
      const latestChildren = parents.map((parent) => {
        const child = commandDb.prepare(`SELECT state, reason, result_json, command_id
          FROM ctm_remote_command_receipts WHERE namespace_hash = ? AND action = ? AND session_id = ?
            AND command_id GLOB ? ORDER BY updated_at DESC LIMIT 1`)
          .get(parent.namespace_hash, 'web.submit_prompt.delivery', sessionId, `${parent.receipt_id}:delivery:*`);
        const submission = submissionDb.prepare(`SELECT status FROM ctm_remote_submissions WHERE message_id = ?`)
          .get(parent.receipt_id);
        let parentWrapped = null;
        let childWrapped = null;
        try { parentWrapped = JSON.parse(parent.result_json || 'null'); } catch { parentWrapped = null; }
        try { childWrapped = JSON.parse(child?.result_json || 'null'); } catch { childWrapped = null; }
        const childOutcome = childWrapped?.result?.result || childWrapped?.result || null;
        const certificate = childOutcome?.delivery_evidence || null;
        const sequenceText = String(child?.command_id || '').split(':delivery:').at(-1) || '';
        const sequence = /^\d{1,16}$/u.test(sequenceText) ? Number(sequenceText) : 0;
        const rawCode = String(childOutcome?.code || childOutcome?.error || child?.reason || '');
        const rawBlocker = String(certificate?.blocker || '');
        const status = String(submission?.status || '');
        const parentReason = String(parent.reason || '');
        return {
          parentState: parent.state === 'completed' ? 'completed' : parent.state === 'unknown' ? 'unknown' : 'reserved',
          parentDescriptorPresent: !!parentWrapped?.result?.root_job,
          parentStatus: parentStatuses.has(status) ? status : (status ? 'other' : 'none'),
          parentReason: fixedCode(parentReason),
          childState: childStates.has(child?.state) ? child.state : 'none',
          childSequence: sequence,
          childCode: fixedCode(rawCode),
          preflightBlocker: blockers.has(rawBlocker) ? rawBlocker : 'none',
          certificateKind: certificate?.kind === 'preflight_no_effect' ? 'preflight_no_effect' : 'none',
        };
      });
      const createdFrame = terminalFrames.find(frame => frame.type === 'created' && frame.id === sessionId);
      const output = terminalRootOutput();
      const tailFrame = latestRootTerminalTail();
      const errorTypes = Array.from(new Set(terminalFrames
        .filter(frame => ['error', 'session-error', 'terminal-error'].includes(frame.type))
        .map(frame => frame.type))).slice(0, 4);
      return {
        parentsFound: parents.length,
        latestChildren,
        serverReplyCode: fixedCode(alphaRootReply?.code || ''),
        sessionCreated: !!createdFrame,
        createdGenerationPresent: Number.isSafeInteger(createdFrame?.generation)
          || Number.isSafeInteger(createdFrame?.session?.generation),
        terminalTailReady: !!tailFrame,
        terminalTailSequencePresent: Number.isSafeInteger(tailFrame?.seq),
        receiverReadyRaw: output.includes('ROOT_RECEIVER_READY_RAW'),
        receiverBytes: Buffer.byteLength(output, 'utf8'),
        receiverCrCount: (output.match(/\r/g) || []).length,
        receiverSubmissionMarkerCount: countRootWrites(),
        terminalErrorFrameTypes: errorTypes,
      };
    } finally {
      commandDb.close();
      submissionDb.close();
    }
  }
  async function waitForRootDeliveryCount(target) {
    try {
      await waitFor(() => countRootWrites() >= target, {
        intervalMs: 25, label: `actual Root logical submission count ${target}`,
      });
      markPhase(target === 1 ? 'first-logical' : 'http-second');
    } catch {
      assert.fail(`actual Root submission count ${target} not observed: ${JSON.stringify({
        phases: phaseMilestones, receiver: safeRootDeliveryDiagnostics(),
      })}`);
    }
  }
  rootAlpha.socket.send(JSON.stringify({
    type: 'submit-prompt', id: sessionId, data: rootText,
    clientMessageId: rootClientMessageId, source: 'http',
  }));
  alphaRootReply = await waitForFixturePhase('root-accepted', () => rootAlpha.frames.find(frame => frame.type === 'submit-prompt-status'
    && frame.clientMessageId === rootClientMessageId && frame.status === 'accepted'), {
    intervalMs: 25, label: 'actual leased WS Root submit reply',
  }, safeRootDeliveryDiagnostics);
  const rootCanonicalDiagnostic = (() => {
    const commandDb = new Database(fixtureTablePath('ctm_remote_command_receipts'), {
      readonly: true, fileMustExist: true,
    });
    const submissionDb = new Database(fixtureTablePath('ctm_remote_submissions'), {
      readonly: true, fileMustExist: true,
    });
    try {
      const candidates = commandDb.prepare(`SELECT receipt_id, session_id, action, state, result_json, created_at
        FROM ctm_remote_command_receipts WHERE command_id = ? AND action = ? AND session_id = ?`)
        .all(rootClientMessageId, 'web.submit_prompt', sessionId);
      const checks = candidates.map((parent) => {
        const row = submissionDb.prepare(`SELECT message_id, session_id, message_type, text_hash, created_at, expires_at
          FROM ctm_remote_submissions WHERE message_id = ?`).get(parent.receipt_id);
        let acceptedDescriptor = null;
        try { acceptedDescriptor = JSON.parse(parent.result_json || 'null')?.result?.root_job || null; }
        catch { acceptedDescriptor = null; }
        return {
          parentCompleted: parent.state === 'completed',
          acceptedDescriptorPresent: !!acceptedDescriptor,
          canonicalRowPresent: !!row,
          rowIdMatchesReceipt: row?.message_id === parent.receipt_id,
          sessionMatches: row?.session_id === sessionId,
          messageTypeMatches: row?.message_type === 'web.submit_prompt',
          textHashMatches: row?.text_hash === remoteStore.submissionTextHash(rootText),
          createdAtFinite: Number.isSafeInteger(row?.created_at) && row.created_at >= 0,
          expiryFiniteAfterCreation: Number.isSafeInteger(row?.expires_at) && row.expires_at > row.created_at,
          expiryMatchesDescriptor: row?.expires_at === acceptedDescriptor?.expires_at,
        };
      });
      return { serverErrorCode: String(alphaRootReply.code || '').slice(0, 64), candidateCount: checks.length, checks };
    } finally {
      commandDb.close();
      submissionDb.close();
    }
  })();
  const selectedHostDiagnostic = alphaRootReply.status === 'accepted' ? null : await waitFor(async () => {
    const response = await fetchFixture(`${server.url}/api/diagnostics/session-diagnostics?session=__host__`
      + '&event=root-prompt-flow-suppressed-failure&hours=24&limit=20');
    if (!response.ok) return false;
    const body = await response.json();
    return body.rows?.find((row) => row.event === 'root-prompt-flow-suppressed-failure'
      && row.payload?.phase === 'canonical_record_proof') || false;
  }, { intervalMs: 25, label: 'sanitized host Root record-proof diagnostic' });
  rootCanonicalDiagnostic.hostDiagnostic = selectedHostDiagnostic ? {
    phase: String(selectedHostDiagnostic.payload.phase || '').slice(0, 48),
    code: String(selectedHostDiagnostic.payload.code || '').slice(0, 64),
    returnedRecordConfirmed: selectedHostDiagnostic.payload.returnedRecordConfirmed === true,
    canonicalRecordConfirmed: selectedHostDiagnostic.payload.canonicalRecordConfirmed === true,
    recordFieldsMatch: selectedHostDiagnostic.payload.recordFieldsMatch === true,
    errorKind: String(selectedHostDiagnostic.payload.errorKind || '').slice(0, 32),
    sourceFile: String(selectedHostDiagnostic.payload.sourceFile || '').slice(0, 64),
    sourceLine: Number.isSafeInteger(selectedHostDiagnostic.payload.sourceLine)
      ? selectedHostDiagnostic.payload.sourceLine : 0,
    nativeHandleOpen: selectedHostDiagnostic.payload.nativeHandleOpen === true,
    nativeHandleClosed: selectedHostDiagnostic.payload.nativeHandleClosed === true,
    failureClass: String(selectedHostDiagnostic.payload.failureClass || '').slice(0, 40),
  } : null;
  assert.equal(alphaRootReply.status, 'accepted', JSON.stringify(rootCanonicalDiagnostic));
  assert.doesNotMatch(JSON.stringify(alphaRootReply), /remote-v2:/u);

  await waitForRootDeliveryCount(1);

  markPhase('root-http-start');
  const rootHttpResponse = await fetchFixture(`${server.url}/api/sessions/${encodeURIComponent(sessionId)}/submit-prompt`, {
    method: 'POST',
    headers: { ...rootAuthHeaders(tokens.rootBeta), 'content-type': 'application/json' },
    body: JSON.stringify({ text: rootText, clientMessageId: rootClientMessageId, source: 'http' }),
  });
  const rootHttpBody = await rootHttpResponse.json();
  assert.equal(rootHttpResponse.status, 202, JSON.stringify(rootHttpBody));
  assert.equal(rootHttpBody.clientMessageId, rootClientMessageId);
  assert.doesNotMatch(JSON.stringify(rootHttpBody), /remote-v2:/u);
  markPhase('root-http-accepted');
  await waitForRootDeliveryCount(2);

  const alphaReplyCount = rootAlpha.frames.filter(frame => frame.type === 'submit-prompt-status'
    && frame.clientMessageId === rootClientMessageId).length;
  rootAlpha.socket.send(JSON.stringify({
    type: 'submit-prompt', id: sessionId, data: rootText,
    clientMessageId: rootClientMessageId, source: 'http',
  }));
  await waitFor(() => rootAlpha.frames.filter(frame => frame.type === 'submit-prompt-status'
    && frame.clientMessageId === rootClientMessageId).length > alphaReplyCount, {
    intervalMs: 25, label: 'same-principal Root duplicate reply',
  });
  assert.equal(countRootWrites(), 2, 'a cached parent cannot add a second physical delivery');
  assert.doesNotMatch(JSON.stringify(rootAlpha.frames.filter(frame => frame.type === 'submit-prompt-status')),
    /remote-v2:/u);

  const rootRowsDb = new Database(fixtureTablePath('ctm_remote_command_receipts'), {
    readonly: true, fileMustExist: true,
  });
  try {
    const parents = rootRowsDb.prepare(`SELECT namespace_hash, receipt_id, state, action
      FROM ctm_remote_command_receipts WHERE command_id = ? AND action = 'web.submit_prompt'
      ORDER BY namespace_hash`).all(rootClientMessageId);
    assert.equal(parents.length, 2, 'the same public id creates one parent per authenticated principal');
    assert.notEqual(parents[0].namespace_hash, parents[1].namespace_hash);
    assert.notEqual(parents[0].receipt_id, parents[1].receipt_id);
    assert.ok(parents.every(row => row.state === 'completed'));
    for (const parent of parents) {
      // A transient preflight blocker (e.g. session_input_in_flight under load) commits a
      // certified no-effect child and the flow auto-retries with the next sequence
      // (root-delivery-runtime preflight_no_effect, root-prompt-flow automatic retry).
      // Only children without that certificate are physical deliveries.
      const children = rootRowsDb.prepare(`SELECT command_id, result_json FROM ctm_remote_command_receipts
        WHERE namespace_hash = ? AND action = 'web.submit_prompt.delivery' AND command_id LIKE ?`)
        .all(parent.namespace_hash, `${parent.receipt_id}:delivery:%`);
      const noEffect = children.filter((child) => {
        let evidence = null;
        try { evidence = JSON.parse(child.result_json || 'null')?.result?.delivery_evidence || null; }
        catch { evidence = null; /* expected: an unparsable row counts as physical */ }
        return evidence?.kind === 'preflight_no_effect' && evidence.parent_receipt_id === parent.receipt_id;
      });
      assert.equal(children.length - noEffect.length, 1,
        `one physical child is committed for each principal-scoped parent (${children.length} children, ${noEffect.length} certified no-effect)`);
    }
  } finally { rootRowsDb.close(); }

  const deniedHttpResponse = await fetchFixture(`${server.url}/api/sessions/${encodeURIComponent(sessionId)}/submit-prompt`, {
    method: 'POST',
    headers: { authorization: `Bearer ${tokens.readOnly}`, 'content-type': 'application/json', 'x-ctm-test-remote': '1' },
    body: JSON.stringify({ text: 'must not type', clientMessageId: 'root-readonly-denial' }),
  });
  const deniedHttpBody = await deniedHttpResponse.json();
  assert.equal(deniedHttpResponse.status, 403, JSON.stringify(deniedHttpBody));
  assert.doesNotMatch(JSON.stringify(deniedHttpBody), /remote-v2:/u);
  const deniedRootDb = new Database(fixtureTablePath('ctm_remote_command_receipts'), {
    readonly: true, fileMustExist: true,
  });
  try {
    assert.equal(deniedRootDb.prepare(`SELECT COUNT(*) AS count FROM ctm_remote_command_receipts
      WHERE command_id = 'root-readonly-denial' AND action = 'web.submit_prompt'`).get().count, 0,
    'HTTP submit auth denial happens before the parent command receipt is reserved');
  } finally { deniedRootDb.close(); }

  async function listSubmissions(token, query = '') {
    const response = await fetchFixture(`${server.url}/api/remote/submissions${query}`, {
      headers: { authorization: `Bearer ${token}`, 'x-ctm-test-remote': '1' },
    });
    return { status: response.status, json: await response.json() };
  }
  const alphaRows = await listSubmissions(tokens.submitAlpha, `?namespace_hash=${'f'.repeat(64)}&namespace=forged&instance_id=other-instance&instance=other-instance`);
  const betaRows = await listSubmissions(tokens.submitBeta);
  assert.equal(alphaRows.status, 200, JSON.stringify(alphaRows.json));
  assert.equal(betaRows.status, 200, JSON.stringify(betaRows.json));
  assert.ok(alphaRows.json.submissions.some((row) => row.message_id === 'shared-submission-command'));
  assert.ok(betaRows.json.submissions.some((row) => row.message_id === 'shared-submission-command'));
  assert.ok(alphaRows.json.submissions.every((row) => !row.message_id.startsWith('remote-v2:')));
  assert.ok(betaRows.json.submissions.every((row) => !row.message_id.startsWith('remote-v2:')));
  assert.equal(alphaRows.json.submissions.some((row) => row.text_preview === 'beta-private-submission'), false);
  assert.equal(betaRows.json.submissions.some((row) => row.text_preview === 'alpha-private-submission'), false);
});

test('remote protocol exposes only the typed registry expected by the mobile relay', () => {
  const registry = remoteProtocol.publicRegistry();
  const types = registry.map((entry) => entry.type);
  assert.ok(types.includes('sessions.list'));
  assert.ok(types.includes('session.send_message'));
  assert.ok(types.includes('session.submit_input'));
  assert.ok(types.includes('session.cancel_stream'));
  assert.ok(types.includes('session.prompt_history'));
  assert.ok(types.includes('session.select_choice'));
  assert.ok(types.includes('session.activate'));
  assert.ok(types.includes('memda.set_model'));
  assert.ok(types.includes('approval.respond'));
  // Waking an asleep session is reply-level.
  assert.equal(registry.find((entry) => entry.type === 'session.activate').scope, 'respond');
  assert.equal(registry.find((entry) => entry.type === 'session.activate').risk, 'high');
  assert.equal(registry.find((entry) => entry.type === 'session.activate').stepUp, false);
  assert.equal(registry.find((entry) => entry.type === 'session.activate').enabled, true);
  assert.equal(types.includes('http.proxy'), false);
  assert.equal(registry.find((entry) => entry.type === 'session.cancel_stream').enabled, true);
  assert.equal(registry.find((entry) => entry.type === 'session.cancel_stream').risk, 'medium');
  assert.equal(registry.find((entry) => entry.type === 'session.submit_input').scope, 'respond');
  assert.equal(registry.find((entry) => entry.type === 'session.submit_input').risk, 'medium');
  assert.equal(registry.find((entry) => entry.type === 'session.submit_input').stepUp, false);
  assert.equal(registry.find((entry) => entry.type === 'session.prompt_history').scope, 'respond');
  assert.equal(registry.find((entry) => entry.type === 'session.prompt_history').risk, 'medium');
  assert.equal(registry.find((entry) => entry.type === 'session.select_choice').scope, 'respond');
  assert.equal(registry.find((entry) => entry.type === 'session.select_choice').risk, 'medium');
  assert.equal(registry.find((entry) => entry.type === 'session.select_choice').stepUp, false);
  assert.equal(registry.find((entry) => entry.type === 'memda.set_model').scope, 'respond');
  assert.equal(registry.find((entry) => entry.type === 'memda.set_model').risk, 'low');
  assert.equal(registry.find((entry) => entry.type === 'approval.respond').enabled, true);
  assert.equal(registry.find((entry) => entry.type === 'approval.respond').stepUp, false);
  assert.equal(registry.find((entry) => entry.type === 'approval.respond').scope, 'respond');
  assert.equal(registry.find((entry) => entry.type === 'approval.respond').risk, 'high');
  assert.equal(registry.find((entry) => entry.type === 'ctm.restart').stepUp, false);
});

test('authorizeRemoteEnvelope validates before applying the existing finite envelope policy', () => {
  const now = Date.now();
  const auth = {
    authenticated: true,
    isLoopback: false,
    source: 'device-token',
    deviceId: 'device-auth-wrapper',
    scopes: new Set(['read', 'respond']),
    stepUpFresh: false,
  };
  const valid = {
    id: 'auth-wrapper-message',
    type: 'sessions.list',
    version: 1,
    created_at: new Date(now).toISOString(),
    body: {},
  };
  assert.equal(remoteProtocol.authorizeRemoteEnvelope(valid, auth, now).ok, true);
  // approval.respond is a paired-device, respond-scoped action without a fresh step-up.
  assert.equal(remoteProtocol.authorizeRemoteEnvelope({ ...valid, type: 'approval.respond' }, auth, now).ok, true);
  // session.kill is a DISABLED type: an admin-scoped device is refused by its own flag, not a step-up.
  const disabled = remoteProtocol.authorizeRemoteEnvelope({ ...valid, type: 'session.kill' }, { ...auth, scopes: new Set(['admin']) }, now);
  assert.equal(disabled.error, 'remote_action_not_enabled');
  assert.equal(disabled.status, 403);
  const stale = remoteProtocol.authorizeRemoteEnvelope({ ...valid, created_at: new Date(now - (6 * 60_000)).toISOString() }, {}, now);
  assert.equal(stale.error, 'message_replay_window_expired', 'validation runs before authorization');
  assert.equal(stale.status, 400);
});

test('empty relay database uses the configured environment account consistently for status and legacy target hints', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-remote-target-empty-'));
  const server = await startServer({ dataDir, readyTimeoutMs: hangGuardMsFor(), env: { MEMDA_RELAY_ACCOUNT_ID: 'env-B' } });
  t.after(async () => {
    await server.stop();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  const statusResponse = await testFetch(`${server.url}/api/remote/status`);
  const status = await statusResponse.json();
  assert.equal(statusResponse.status, 200);
  assert.equal(status.instance.relay_account_id, 'env-B');
  const response = await testFetch(`${server.url}/api/remote/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ message: {
      id: 'empty-db-target-hint',
      type: 'instance.status',
      version: 1,
      created_at: new Date().toISOString(),
      account_id: status.instance.relay_account_id,
      instance_id: status.instance.id,
      body: {},
    } }),
  });
  const result = await response.json();
  assert.equal(response.status, 200, JSON.stringify(result));
  assert.equal(result.ok, true);
});

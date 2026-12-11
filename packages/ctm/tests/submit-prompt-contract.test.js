'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const observer = require('../lib/remote-submission-observer');
const { createRemoteSubmissionDurability } = require('../lib/remote-submission-durability');
const { createRemoteSubmissionStatusWriter } = require('../lib/remote-submission-status');
const contract = require('../lib/prompt-submission-contract');
const submissionAck = require('../lib/submission-ack');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { extractFunctionSource } = require('./helpers/source-slice');
const server = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js');
const queuedFollowup = require('../lib/remote-submission-queued-followup');
const durabilitySource = fs.readFileSync(path.join(__dirname, '..', 'lib', 'remote-submission-durability.js'), 'utf8');
// The leased half of the Memda turn
// (`_handleMemdaMessageWithTranscriptLease`) moved verbatim to
// lib/memda/turn.js. The ordering contracts below are unchanged — they just
// have to read the region where it now lives. The function runs to the end of
// that module, so the slice is "from the signature onwards".
const memdaTurnSrc = require('./helpers/source-slice').readLogicalSource(require('node:path').resolve(path.join(__dirname, '..', 'lib', 'memda', 'turn.js')));
const leasedTurnBody = memdaTurnSrc.slice(memdaTurnSrc.indexOf('async function handleMemdaMessageWithTranscriptLease'));
const outboxModule = require('../public/js/prompt-outbox');

test('write sequence records the envelope before paste, settles, then sends Enter separately', async () => {
  const events = ['envelope:accepted'];
  const payload = observer.remoteSubmissionWritePayload('line one\nline two', { bracketedPasteCapable: true });
  const result = await contract.executeTerminalWriteSequence({
    payload,
    write: data => events.push(`write:${JSON.stringify(data)}`),
    onTextWritten: () => events.push('status:typed'),
    settle: async () => events.push('settle'),
    isLive: () => true,
    onBeforeEnter: () => events.push('marker'),
  });
  assert.equal(result.ok, true);
  assert.deepEqual(events, [
    'envelope:accepted',
    `write:${JSON.stringify('\x1b[200~line one\nline two\x1b[201~')}`,
    'status:typed', 'settle', 'marker', `write:${JSON.stringify('\r')}`,
  ]);
  assert.equal(payload.includes('\r'), false);
});

test('write sequence refuses Enter when the session stops during settle', async () => {
  const writes = [];
  const result = await contract.executeTerminalWriteSequence({
    payload: 'prompt', write: data => writes.push(data), settle: async () => {}, isLive: () => false,
  });
  assert.deepEqual(result, { ok: false, error: 'session_not_live_before_enter' });
  assert.deepEqual(writes, ['prompt']);
});

// executeTerminalWriteSequence must OBSERVE each
// write() outcome instead of discarding its return value. A write() that
// resolves { ok: false, reason } (the normalized shape a caller wraps
// handleInput's rejection into) must short-circuit as a refusal, never
// silently fall through to the observer as if the bytes landed. The caller
// treats a refused TEXT write very differently
// from a refused ENTER write (the text may have already landed), so the
// result must say WHICH write was refused via `stage`.
test('write sequence observes a refused TEXT write and never proceeds to settle/Enter', async () => {
  const events = [];
  const result = await contract.executeTerminalWriteSequence({
    payload: 'prompt',
    write: (data) => { events.push(`write:${data}`); return { ok: false, reason: 'terminal_input_pty_unavailable' }; },
    onTextWritten: () => events.push('status:typed'),
    settle: async () => events.push('settle'),
    isLive: () => true,
    onBeforeEnter: () => events.push('marker'),
  });
  assert.deepEqual(result, {
    ok: false, error: 'terminal_input_refused', stage: 'text', reason: 'terminal_input_pty_unavailable',
  });
  assert.deepEqual(events, ['write:prompt'], 'onTextWritten/settle/Enter must never run once the text write is refused');
});

test('write sequence observes a refused ENTER write after a successful text write', async () => {
  const events = [];
  const writeReasons = { '\r': { ok: false, reason: 'terminal_input_transport_unavailable' } };
  const result = await contract.executeTerminalWriteSequence({
    payload: 'prompt',
    write: (data) => { events.push(`write:${data}`); return writeReasons[data] || { ok: true }; },
    onTextWritten: () => events.push('status:typed'),
    settle: async () => events.push('settle'),
    isLive: () => true,
    onBeforeEnter: () => events.push('marker'),
  });
  assert.deepEqual(result, {
    ok: false, error: 'terminal_input_refused', stage: 'enter', reason: 'terminal_input_transport_unavailable',
  });
  assert.deepEqual(events, ['write:prompt', 'status:typed', 'settle', 'marker', 'write:\r']);
});

test('submission validation bounds hostile payloads before any write', () => {
  assert.equal(contract.validateSubmission('ok', { maxBytes: 1024 }).ok, true);
  const tooLarge = contract.validateSubmission('x'.repeat(10 * 1024 * 1024), { maxBytes: 1024 * 1024 });
  assert.equal(tooLarge.ok, false);
  assert.equal(tooLarge.code, 'prompt_too_large');
  assert.equal(tooLarge.bytes, 10 * 1024 * 1024);
});

test('Memda acknowledgement is independent of content echo and follows durable evidence', () => {
  const acceptStart = server.indexOf('async function _acceptMemdaSubmissionEnvelope');
  const acceptEnd = server.indexOf('\nasync function _confirmMemdaSubmissionDelivery', acceptStart);
  const acceptBody = server.slice(acceptStart, acceptEnd);
  const acceptedGuard = acceptBody.indexOf('if (CTM_SUBMIT_ACK_TRUTH && !acceptedEnvelope)');
  const accepted = acceptBody.indexOf("_sendMemdaSubmissionStatus(ws, session.id, clientMessageId, 'accepted'");
  assert.ok(acceptedGuard >= 0 && acceptedGuard < accepted);

  const confirmStart = acceptEnd;
  const confirmEnd = server.indexOf('\n// seam 1:', confirmStart);
  const confirmBody = server.slice(confirmStart, confirmEnd);
  const delivered = confirmBody.indexOf("runtimeInput, 'delivered', 'durable_user_message_appended'");
  const deliveredGuard = confirmBody.indexOf('if (deliveredEnvelope) return true');
  assert.ok(delivered >= 0 && delivered < deliveredGuard);

  const body = leasedTurnBody;
  const acceptCall = body.indexOf('_acceptMemdaSubmissionEnvelope(ws, session, msg, internal, runtimeInput)');
  const append = body.indexOf('memdaTranscript.appendUserMessage');
  const confirmCall = body.indexOf('_confirmMemdaSubmissionDelivery(ws, session, msg, runtimeInput)');
  const sentGuard = body.indexOf('if (deliveryRecorded)', confirmCall);
  const sent = body.indexOf("_sendMemdaSubmissionStatus(ws, session.id, clientMessageId, 'sent'", confirmCall);
  const echo = body.indexOf('if (!permissionContinuation && msg.echoUser)');
  assert.ok(acceptCall >= 0 && acceptCall < append);
  assert.ok(append < confirmCall && confirmCall < sentGuard && sentGuard < sent && sent < echo);
  // The durable-row signal lives in the sentDetails object, inside the guard and before the status calls.
  assert.match(body.slice(sentGuard, echo), /signal:\s*continuationAccepted \? 'continuation_accepted' : 'durable_row'/);
});

test('outbox truth flag defaults on and is included in the server hello', () => {
  assert.match(server, /const CTM_OUTBOX_TRUTH = process\.env\.CTM_OUTBOX_TRUTH !== '0'/);
  assert.match(server, /outboxTruth:\s*CTM_OUTBOX_TRUTH/);
});

test('durable evidence predicate accepts exactly sent durable-row frames', () => {
  assert.equal(outboxModule.isDurableEvidence({ status: 'sent', signal: 'durable_row' }), true);
  assert.equal(outboxModule.isDurableEvidence({ status: 'accepted', signal: 'durable_row' }), false);
  assert.equal(outboxModule.isDurableEvidence({ status: 'sent', signal: 'continuation_accepted' }), false);
  assert.equal(outboxModule.isDurableEvidence({ status: 'sent', reason: 'durable_user_message_appended' }), false);
});

test('replay and continuation branches emit evidence that matches their durable truth', () => {
  for (const status of ['sent', 'accepted', 'failed', 'blocked']) {
    const response = submissionAck.memdaStoredSubmissionResponse({
      action: 'replay', replayStatus: status, reason: 'duplicate_replay',
    }, 'composer');
    const frame = submissionAck.memdaSubmissionStatusFrame('session-1', 'client-1', response.status, response.details);
    assert.equal(outboxModule.isDurableEvidence(frame), status === 'sent');
    assert.equal(frame.signal, status === 'sent' ? 'durable_row' : '');
    assert.equal(frame.message === 'Sent (already delivered)', status === 'sent');
  }

  const leaseBody = leasedTurnBody;
  assert.match(leaseBody, /continuationAccepted = permissionContinuation \|\| isRetryResend/);
  assert.match(leaseBody, /signal:\s*continuationAccepted \? 'continuation_accepted' : 'durable_row'/);
});

test('durable replay evidence leaves an observable server counter', () => {
  const start = server.indexOf('function _sendStoredMemdaSubmissionDecision');
  const end = server.indexOf('\nfunction ', start + 1);
  const body = server.slice(start, end);
  assert.match(body, /recordSessionDiagnostic\([\s\S]*memda-submission-durable-replay/);
});

test('dedup read refusal stays fail-closed without claiming the original was not submitted', () => {
  const response = submissionAck.memdaStoredSubmissionResponse({
    action: 'error', reason: 'dedup_unavailable',
  }, 'composer');
  const frame = submissionAck.memdaSubmissionStatusFrame('session-1', 'client-1', response.status, response.details);
  assert.equal(frame.status, 'blocked');
  assert.equal(frame.reason, 'dedup_unavailable');
  assert.equal(frame.retryable, true);
  assert.equal(frame.signal, '');
  assert.equal(frame.message,
    'CTM cannot yet reconcile the original request. This replay has not started an additional attempt.');
  assert.equal(outboxModule.isDurableEvidence(frame), false);
  assert.deepEqual(response.result, { ok: false, code: 'dedup_unavailable' });
  const conflict = submissionAck.memdaStoredSubmissionResponse({
    action: 'conflict', reason: 'idempotency_conflict',
  }, 'composer');
  assert.equal(conflict.details.retryable, false);
  assert.equal(conflict.details.message, 'This submission id was already used for different prompt text.');
  assert.deepEqual(conflict.result, { ok: false, code: 'idempotency_conflict' });
});

test('Memda duplicate arbitration happens before the transcript lease', () => {
  const start = server.indexOf('async function handleMemdaMessage');
  const end = server.indexOf('\nfunction _sendMemdaSubmissionStatus', start);
  const body = server.slice(start, end);
  const durableRead = body.indexOf('_readStoredMemdaSubmissionDecision');
  const inFlightClaim = body.indexOf('memdaSubmissionInFlight.begin');
  const transcriptLease = body.indexOf('withTranscriptMutation');
  assert.ok(durableRead >= 0 && durableRead < inFlightClaim && inFlightClaim < transcriptLease);
});

test('smart-routing manager turns use the same durable acknowledgement envelope', () => {
  const body = leasedTurnBody;
  const managerInput = body.indexOf('const managerRuntimeInput = _runtimeInputBaseForSession');
  const accept = body.indexOf('_acceptMemdaSubmissionEnvelope(ws, session, msg, internal, managerRuntimeInput)');
  const managerTurn = body.indexOf('_handleMemdaSmartRoutingManagerTurn', accept);
  const confirm = body.indexOf('_confirmMemdaSubmissionDelivery(', managerTurn);
  const sent = body.indexOf("_sendMemdaSubmissionStatus(ws, session.id, clientMessageId, 'sent'", confirm);
  assert.ok(managerInput >= 0 && managerInput < accept && accept < managerTurn && managerTurn < confirm && confirm < sent);
});

function makeStatusWriter(options = {}) {
  const db = {};
  const session = { id: 'sess-1' };
  const current = { db, dbPath: '/fixture/status.db', instanceId: 'status-instance', session };
  const frames = [];
  const diagnostics = [];
  const updates = [];
  const writer = createRemoteSubmissionStatusWriter({
    getDb: () => current.db, getDbPath: () => current.dbPath,
    getInstanceId: () => current.instanceId, getSession: () => current.session,
    updateRemoteSubmission: async (...args) => {
      updates.push(args);
      if (options.onUpdate) return options.onUpdate({ args, current, db, session });
      return { message_id: args[1], message_type: 'web.submit_prompt', ...args[2] };
    },
    publicSubmission: row => row,
    remoteSubmissionIdentity: async () => null,
    broadcastSubmissionStatus: args => frames.push({ kind: 'private', args }),
    broadcastLegacyLoopbackStatus: (...args) => frames.push({ kind: 'legacy', args }),
    isWebPromptSubmission: row => row?.message_type === 'web.submit_prompt',
    submitterMap: new Map([['web-client', {}]]), redact: value => value,
    buildPromptStatus: (...args) => ({ type: 'submit-prompt-status', sessionId: args[0], messageId: args[1], status: args[2] }),
    broadcastPromptStatus: (...args) => {
      frames.push({ kind: 'prompt', args });
      return { type: 'submit-prompt-status', status: args[2] };
    },
    counters: { increment() {} }, runtimeResultForStatus: () => '', recordRuntimeInputResult() {},
    recordSessionDiagnostic: (...args) => diagnostics.push(args), send() {}, clients: () => new Set(),
    broadcastAll: payload => frames.push({ kind: 'all', payload }), errorSink: { report() {} },
    isRootDeliveryJobLifetimeCurrent: lifetime => lifetime?.current === true,
  });
  return { writer, frames, diagnostics, updates, current, db, session };
}

test('the real status writer broadcasts the authorized web verdict after a store failure', async () => {
  const harness = makeStatusWriter({ onUpdate: async () => { throw new Error('fixture store failure'); } });
  await harness.writer('sess-1', 'web-client', 'needs_attention', {
    reason: 'delivery_error', message: 'Please retry.', source: 'web',
  });
  assert.equal(harness.updates[0][0], harness.db);
  assert.equal(harness.updates[0][1], 'web-client');
  assert.ok(harness.frames.some(frame => frame.kind === 'all'));
  assert.ok(harness.frames.some(frame => frame.kind === 'prompt'));
  assert.equal(harness.diagnostics.at(-1)[2].storeError, true);
});

// queued_by_agent is a sent-class confirmation, so the real status writer
// must persist acceptedAt together with the status update.
test("_storeRemoteSubmissionStatus stamps accepted_at for 'queued_by_agent' the same as the other sent-class statuses", async () => {
  const harness = makeStatusWriter();
  await harness.writer('sess-1', 'web-client', 'queued_by_agent', { reason: 'agent_queue_echo', message: 'queued' });
  assert.strictEqual(harness.updates.length, 1);
  assert.equal(harness.updates[0][0], harness.db);
  assert.ok(harness.updates[0][2].acceptedAt,
    "'queued_by_agent' must stamp acceptedAt just like the other sent-class statuses");
});

test('the real status writer suppresses frames after Root lifetime or captured owner identity changes', async () => {
  const privateId = `remote-v2:${'b'.repeat(64)}`;
  const wrongLifetime = makeStatusWriter({ onUpdate: async () => assert.fail('wrong lifetime must stop before store') });
  await wrongLifetime.writer('sess-1', privateId, 'failed', {}, { current: false });
  assert.deepEqual(wrongLifetime.frames, []);

  for (const replace of ['db', 'dbPath', 'instanceId', 'session']) {
    const harness = makeStatusWriter({ onUpdate: async ({ current }) => {
      current[replace] = replace === 'db' ? {} : replace === 'dbPath' ? '/fixture/replaced.db'
        : replace === 'instanceId' ? 'replaced-instance' : { id: 'sess-1' };
      throw new Error('fixture store failure after captured identity changed');
    } });
    const lifetime = {
      current: true, databaseHandle: harness.db, instanceId: 'status-instance',
      sessionId: 'sess-1', parentReceiptId: privateId, session: harness.session,
    };
    await harness.writer('sess-1', privateId, 'failed', {}, lifetime);
    assert.deepEqual(harness.frames, [], `${replace} replacement must fence all status frames`);
  }
});

test('terminal submission confirmation checks the live transcript source off-thread when the prompt index lags', () => {
  const durableCheck = extractFunctionSource(server, '_remoteSubmissionDurablePromptMatch', { kind: 'function' }).text;
  assert.match(durableCheck, /_remoteSubmissionDurability\.match\(sessionId, text, options\)/);

  const evidenceSources = extractFunctionSource(durabilitySource, 'loadEvidenceSources', { kind: 'function' }).text;
  assert.match(evidenceSources, /loadPromptMessages\(sessionId, \{ noCache: true \}\)/);
  assert.match(evidenceSources, /loadSourceTailMessages\(sessionId\)/);

  const sourceTail = extractFunctionSource(durabilitySource, 'loadSourceTailMessages', { kind: 'function' }).text;
  assert.match(sourceTail, /statFiles\(/);
  assert.match(sourceTail, /op:\s*'parseJsonlTail'/);
  assert.doesNotMatch(sourceTail, /fs\.(?:readFileSync|openSync|readSync|statSync)/,
    'remote confirmation must not move transcript filesystem reads onto the main loop');
});

test('durability reader confirms a prompt from a bounded provider transcript tail', async () => {
  const readRequests = [];
  const diagnostics = [];
  const durability = createRemoteSubmissionDurability({
    getSession: () => ({ jsonlPath: '/tmp/ctm-test-session.jsonl' }),
    loadPromptMessages: async () => ({ promptMessages: [] }),
    resolveAllSessionFiles: async () => assert.fail('direct live source should avoid fallback discovery'),
    statFiles: async filePaths => new Map(filePaths.map(filePath => [filePath, { exists: true, size: 4096 }])),
    readOffThread: async (request) => {
      readRequests.push(request);
      return request.onSuccess({ messages: [{ text: 'web prompt', timestamp: 2000 }] });
    },
    runWithConcurrency: async (items, _limit, worker) => Promise.all(items.map(worker)),
    recordDiagnostic: (...args) => diagnostics.push(args),
    breaker: { name: 'test-breaker' },
    maxPromptBytes: 1024,
  });

  const match = await durability.match('session-1', 'web prompt', { minTimestampMs: 1000 });
  assert.equal(match.matched, true);
  assert.equal(match.evidenceSource, 'transcript-tail');
  assert.equal(readRequests.length, 1);
  assert.equal(readRequests[0].op, 'parseJsonlTail');
  assert.equal(readRequests[0].requestClass, 'interactive');
  assert.equal(readRequests[0].payload.maxBytes, (1024 * 2) + (256 * 1024));
  assert.deepEqual(diagnostics, []);
});

test('submission-row healing reuses one transcript evidence load per session', () => {
  const heal = extractFunctionSource(server, '_healRemoteSubmissionRows', { kind: 'function' }).text;
  assert.match(heal, /const evidenceSourcesBySession = new Map\(\)/);
  assert.match(heal, /evidenceSourcesBySession\.get\(row\.session_id\)/);
  assert.match(heal, /_remoteSubmissionDurability\.loadEvidenceSources\(row\.session_id\)/);
  assert.match(heal, /evidenceSources = await evidenceSourcesPromise/);
});

function runHeal({ rows, matchFor }) {
  const fnSource = extractFunctionSource(server, '_healRemoteSubmissionRows', { kind: 'function' }).text;
  const diagnostics = [];
  const loads = [];
  const ctx = {
    // _healRemoteSubmissionRows now consults queuedFollowup.QUEUED_PROMOTABLE_STATUSES
    // before the web/non-web branching, so every heal sandbox must provide the module. These rows are
    // needs_attention (never promotable), so behaviour here is unchanged.
    queuedFollowup,
    _remoteSubmissionDurability: {
      canHealRow: () => true,
      loadEvidenceSources: async (sid) => { loads.push(sid); return { indexedMessages: [1, 2, 3], sourceTailMessages: [1] }; },
    },
    _remoteSubmissionDurablePromptMatch: async (sid, text) => matchFor(text),
    // Web prompts are reconciled by the Root prompt flow; the durable-evidence heal under test
    // owns the remaining (phone-reply) rows.
    _isWebPromptSubmission: () => false,
    _remoteCommandRuntime: { captureRootPromptCoordinator: () => ({ isCurrent: () => true }) },
    rootPromptFlow: { reconcileRows: async () => [] },
    sessions: new Map(),
    _storeRemoteSubmissionStatus: async (sid, mid, status) => ({ session_id: sid, message_id: mid, status }),
    recordSessionDiagnostic: (...args) => diagnostics.push(args),
  };
  vm.createContext(ctx);
  vm.runInContext(`${fnSource}\nthis._fn = _healRemoteSubmissionRows;`, ctx);
  return ctx._fn(rows).then((healed) => ({ healed, diagnostics, loads }));
}

test('heal records one diagnostic per session for unmatched healable rows', async () => {
  const rows = [
    { session_id: 's1', message_id: 'm1', text_preview: 'hit', status: 'needs_attention' },
    { session_id: 's1', message_id: 'm2', text_preview: 'miss', status: 'needs_attention' },
    { session_id: 's1', message_id: 'm3', text_preview: 'miss', status: 'needs_attention' },
  ];
  const { healed, diagnostics, loads } = await runHeal({ rows, matchFor: (t) => ({ matched: t === 'hit', evidenceSource: 'message-index' }) });
  assert.equal(healed[0].status, 'durable_user_message_seen');
  assert.equal(healed[1].status, 'needs_attention');
  assert.equal(diagnostics.length, 1);
  assert.equal(diagnostics[0][0], 's1');
  assert.equal(diagnostics[0][1], 'remote-submission-heal-unmatched');
  assert.equal(diagnostics[0][2].count, 2);
  assert.deepEqual(Array.from(diagnostics[0][2].messageIds), ['m2', 'm3']);
  assert.equal(diagnostics[0][2].indexedMessages, 3);
  assert.equal(diagnostics[0][2].sourceTailMessages, 1);
  assert.equal(loads.length, 1);
});

test('a fully matched heal pass records no unmatched diagnostic', async () => {
  const rows = [{ session_id: 's1', message_id: 'm1', text_preview: 'hit', status: 'needs_attention' }];
  const { healed, diagnostics } = await runHeal({ rows, matchFor: () => ({ matched: true, evidenceSource: 'message-index' }) });
  assert.equal(healed[0].status, 'durable_user_message_seen');
  assert.deepEqual(diagnostics, []);
});

// The read-path heal
// widens to a queued_by_agent row inside the 30-minute horizon — web OR non-web (queued_by_agent is
// also written for a phone reply / session.send_message). It runs the durable-only follow-up ONCE, which
// matches on the FULL text (ctm_remote_submission_text) — the 240-char preview, cut mid
// attachment-token, would not match on its own. Every row in another status keeps today's behaviour.
function runWebHeal({ rows, fullText, match, now, sessions }) {
  const healSource = extractFunctionSource(server, '_healRemoteSubmissionRows', { kind: 'function' }).text;
  const depsSource = extractFunctionSource(server, '_queuedFollowupDeps', { kind: 'function' }).text;
  const stepSource = extractFunctionSource(server, '_runQueuedFollowupStep', { kind: 'function' }).text;
  const diagnostics = [];
  const stores = [];
  const ctx = {
    queuedFollowup,
    console, Promise, Date,
    dbModule: { getDb: () => ({}) },
    remoteRelayStore: { getSubmissionText: (_db, messageId) => (typeof fullText === 'function' ? fullText(messageId) : fullText) },
    recordSessionDiagnostic: (...args) => diagnostics.push(args),
    _storeRemoteSubmissionStatus: async (...args) => {
      stores.push(args);
      return { session_id: args[0], message_id: args[1], status: args[2] };
    },
    _readPromptSubmissionByMessageId: async (messageId) => rows.find((row) => row.message_id === messageId) || null,
    _remoteSubmissionDurablePromptMatch: async (_sessionId, text) => match(text),
    _isWebPromptSubmission: (row) => String(row?.message_type || '') === 'web.submit_prompt',
    _remoteSubmissionDurability: {
      canHealRow: () => true,
      loadEvidenceSources: async () => ({ indexedMessages: [], sourceTailMessages: [] }),
    },
    _remoteCommandRuntime: { captureRootPromptCoordinator: () => ({ isCurrent: () => true, sessionSnapshots: new Map() }) },
    rootPromptFlow: { reconcileRows: async () => [] },
    sessions: sessions || new Map(),
  };
  vm.createContext(ctx);
  vm.runInContext(`${depsSource}\n${stepSource}\n${healSource}\nthis._fn = _healRemoteSubmissionRows;`, ctx);
  return ctx._fn(rows).then((healed) => ({ healed, diagnostics, stores }));
}

test('the heal promotes a web queued_by_agent row via the FULL text and leaves other web rows alone', async () => {
  const now = Date.now();
  const PREVIEW_CUT = 'I am confused. [Image #1: "/home/u';
  const FULL = `${PREVIEW_CUT}ser/bdec68a.png"]`;
  const rows = [
    { message_id: 'web-1', session_id: 's1', message_type: 'web.submit_prompt', status: 'queued_by_agent', accepted_at: now, created_at: now, attempts: 0, text_preview: PREVIEW_CUT, result: { source: 'remote-api' } },
    { message_id: 'web-2', session_id: 's1', message_type: 'web.submit_prompt', status: 'needs_attention', accepted_at: now, created_at: now, text_preview: 'other', result: {} },
    { message_id: 'web-3', session_id: 's1', message_type: 'web.submit_prompt', status: 'queued_by_agent', accepted_at: now - queuedFollowup.QUEUED_FOLLOWUP_HORIZON_MS - 1, created_at: now, text_preview: FULL, result: {} },
    // queued_by_agent is also written for NON-web sends (a phone reply,
    // session.send_message), so the heal's queued branch must not be fenced to web prompt rows.
    { message_id: 'phone-1', session_id: 's1', message_type: 'session.send_message', status: 'queued_by_agent', accepted_at: now, created_at: now, attempts: 0, text_preview: PREVIEW_CUT, result: { source: 'phone' } },
    // …and every other non-web row keeps today's behaviour (here: not promotable, left as-is).
    { message_id: 'phone-2', session_id: 's1', message_type: 'session.send_message', status: 'needs_attention', accepted_at: now, created_at: now, text_preview: 'other', result: {} },
  ];
  const { healed, stores } = await runWebHeal({
    rows,
    fullText: (messageId) => ((messageId === 'web-1' || messageId === 'phone-1') ? FULL : null),
    // Only the FULL form matches — the preview, cut mid-token, would not.
    match: (text) => ({ matched: text.includes('/bdec68a.png"]'), evidenceSource: 'message-index' }),
  });
  assert.equal(healed[0].status, 'durable_user_message_seen', 'the queued web row inside the horizon is promoted');
  assert.equal(healed[1].status, 'needs_attention', 'a non-promotable web row is untouched');
  assert.equal(healed[2].status, 'queued_by_agent', 'a queued web row past the horizon is left as-is');
  assert.equal(healed[3].status, 'durable_user_message_seen', 'a queued NON-web row inside the horizon is promoted too');
  assert.equal(healed[4].status, 'needs_attention', 'a non-web row in another status keeps today\'s behaviour');
  assert.equal(stores.length, 2);
  assert.equal(stores[0][2], 'durable_user_message_seen');
  assert.equal(stores[0][3].reason, 'queued_prompt_transcript_match');
  assert.equal(stores[1][1], 'phone-1');
  assert.equal(stores[1][2], 'durable_user_message_seen');
  assert.equal(stores[1][3].reason, 'queued_prompt_transcript_match');
});

'use strict';

// Prompt-lane tests.
// A conv-only ACP session (`transport: 'acp'`, today the DeepSeek Harness) has no PTY, so the prompt
// lane in lib/acp/dsh-prompt-lane.js owns its turns. Every case here drives the REAL lane with a fake
// ACP client, a fake runtime and recording status/approval/chip sinks; the ACP permission and
// tool_call payloads are read straight off the golden wire fixture (the source of truth) so a
// wire change shows up here instead of in a hand-copied literal. No child process is spawned,
// no file is written and no new WebSocket frame type is invented.
// The three suites share one file on purpose: the test-file-count ratchet counts files, not cases.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { createDshPromptLane, TURN_IN_FLIGHT_MESSAGE } = require('../lib/acp/dsh-prompt-lane');
const { isAcpSession } = require('../lib/session-transport');
const { publicSubmissionStatus } = require('../lib/prompt-submission-contract');
const stateSync = require('../lib/ws/state-sync');
const { dispatchWs } = require('../lib/ws-router');

const FIXTURE_PATH = path.join(__dirname, 'fixtures/acp/dsh-0.2.1-rc.2-turn.jsonl');
const ACP_SESSION_ID = '5e556ee9-5e55-445a-8574-6e5dcc4c688d';

// The golden exchange, read off the fixture rather than re-typed.
function golden() {
  const records = fs.readFileSync(FIXTURE_PATH, 'utf8').split('\n').filter(Boolean)
    .map((line) => JSON.parse(line));
  const updates = records.filter((record) => record.msg && record.msg.method === 'session/update')
    .map((record) => record.msg.params.update);
  const permissionMsg = records
    .find((record) => record.msg && record.msg.method === 'session/request_permission').msg;
  const responseMsg = records
    .find((record) => record.dir === 'client->agent' && record.msg && record.msg.id === 0).msg;
  return {
    toolCall: updates.find((update) => update.sessionUpdate === 'tool_call'),
    permission: permissionMsg.params,
    permissionResponse: responseMsg.result,
  };
}

const GOLDEN = golden();

function tick() { return new Promise((resolve) => setImmediate(resolve)); }

// --- rig ---------------------------------------------------------------------

// The lane's observable surface: the ACP client calls it makes, the transcript rows it appends, the
// statuses it stores, the runtime approvals it asks for/resolves, and the chip transitions it asks
// the server for. `events` keeps one global order so "the user row was appended BEFORE the wire
// write" is provable rather than asserted per-sink.
function harness() {
  const events = [];
  const statuses = [];
  const approvals = [];
  const resolutions = [];
  const marks = [];
  const promptCalls = [];
  const cancelCalls = [];
  const logs = [];
  const wakes = [];
  // step 3: every completed-turn edge the lane reports to the model-owner observer.
  const observes = [];
  const transcript = {
    rows: [],
    appendUserPrompt(prompt) {
      events.push('user-row');
      transcript.rows.push({ type: 'user', ...prompt });
      return { type: 'user' };
    },
    flush() { events.push('flush'); return null; },
    appendTurnFailed(message) {
      events.push('turn-failed');
      transcript.rows.push({ type: 'failed', message });
      return { type: 'failed' };
    },
  };
  let resolvePrompt = null;
  let rejectPrompt = null;
  const promptResolvers = [];
  const client = {
    prompt(args) {
      promptCalls.push(args);
      events.push('prompt');
      return new Promise((resolve, reject) => {
        promptResolvers.push({ resolve, reject });
        resolvePrompt = resolve;
        rejectPrompt = reject;
      });
    },
    cancel(args) { cancelCalls.push(args); events.push('cancel'); return 0; },
  };
  const session = { id: 's-dsh', type: 'session', transport: 'acp', _dshTranscript: transcript };
  const runtime = { acpSessionId: ACP_SESSION_ID, client };
  const lane = createDshPromptLane({
    getSession: (id) => (id === session.id ? session : null),
    getRuntime: (id) => (id === session.id ? runtime : null),
    storeStatus: (sessionId, messageId, status, details) => {
      statuses.push({ sessionId, messageId, status, details });
      events.push(`status:${status}`);
    },
    recordRuntimeApprovalRequested: (input) => { approvals.push(input); events.push('approval-requested'); },
    resolveRuntimeApproval: (approvalId, patch) => {
      resolutions.push({ approvalId, patch });
      events.push('approval-resolved');
    },
    markTurnOpen: (s) => { marks.push(['open', s.id]); events.push('turn-open'); },
    markWaiting: (s, blocking) => {
      marks.push([blocking ? 'needs-you' : 'idle', s ? s.id : null]);
      events.push(blocking ? 'needs-you' : 'idle');
    },
    markTurnClosed: (s) => { marks.push(['closed', s.id]); events.push('turn-closed'); },
    // the asleep-session wake request (server.js: _startDeferredRestoreSession).
    requestWake: (s) => { wakes.push(s); events.push('wake'); },
    // step 3: the model-owner observer a COMPLETED turn reports through, exactly once.
    observeCompletedTurn: (s, options) => {
      observes.push({ sessionId: s && s.id, options });
      events.push('observe-completed-turn');
    },
    now: () => 1000,
    log: (entry) => logs.push(entry),
  });
  return {
    lane, session, runtime, client, transcript, events, statuses, approvals, resolutions, marks,
    promptCalls, cancelCalls, logs, wakes, observes,
    settlePrompt: (value) => resolvePrompt(value),
    failPrompt: (error) => rejectPrompt(error),
    // Nth-prompt control, for the cases that start a second turn after the first has settled.
    settlePromptAt: (index, value) => promptResolvers[index].resolve(value),
    failPromptAt: (index, error) => promptResolvers[index].reject(error),
  };
}

function sendSend(h, extra = {}) {
  // The server wires `wrapDeliver` around `deliverTerminal`; a non-ACP submission must never reach
  // the wrapped function, so every rig throws from it.
  const deliver = h.lane.wrapDeliver(() => { throw new Error('non-ACP deliver path reached'); });
  return deliver({ sessionId: h.session.id, text: 'make a file', submissionId: 'sub-1', source: 'web', ...extra });
}

// --- transport predicate -----------------------------------------

describe('session-transport predicates', () => {
  test('only transport=acp is an ACP session', () => {
    assert.equal(isAcpSession({ transport: 'acp' }), true);
    assert.equal(isAcpSession({ type: 'memda' }), false);
    assert.equal(isAcpSession(undefined), false);
  });
});

// --- the prompt turn --------------------------------------------------

describe('one turn, one session/prompt', () => {
  test('appends the user row, then accepted, then one session/prompt, and returns sent without waiting for the turn', async () => {
    const h = harness();
    const promise = sendSend(h);

    // order, proven against the sink timeline: the transcript row lands BEFORE the wire write.
    assert.deepEqual(h.statuses.map((s) => s.status), ['received', 'durable_user_message_seen']);
    assert.ok(h.events.indexOf('user-row') < h.events.indexOf('prompt'),
      'the user row must be appended before session/prompt is written');
    assert.ok(h.events.indexOf('status:received') < h.events.indexOf('prompt'));
    assert.equal(h.promptCalls.length, 1, 'exactly one session/prompt');
    assert.deepEqual(h.promptCalls[0], { sessionId: ACP_SESSION_ID, text: 'make a file' });
    assert.equal(h.transcript.rows.length, 1);
    assert.equal(h.transcript.rows[0].text, 'make a file');
    assert.equal(h.transcript.rows[0].clientMessageId, 'sub-1');

    // The two stored statuses are what the client renders accepted → sent, through the ONE mapping
    // the terminal path already uses (no new frame type).
    assert.equal(publicSubmissionStatus(h.statuses[0].status).status, 'accepted');
    const sentFrame = publicSubmissionStatus(h.statuses[1].status);
    assert.equal(sentFrame.status, 'sent');
    assert.equal(sentFrame.signal, 'durable_row');
    assert.equal(h.statuses[0].sessionId, 's-dsh');
    assert.equal(h.statuses[0].messageId, 'sub-1');

    // The delivery resolves on the WIRE WRITE, while the turn is still running: the root delivery
    // permit must not be held for the whole turn (lib/root-delivery-runtime.js awaits this).
    const result = await promise;
    assert.deepEqual(result, { ok: true, status: 'sent', signal: 'durable_row', source: 'web' });
    assert.equal(h.promptCalls.length, 1, 'the delivery never re-sends');
    assert.equal(h.events.includes('flush'), false, 'nothing was flushed while the turn runs');
    assert.deepEqual(h.marks, [['open', 's-dsh']], 'the chip is still running');
    assert.deepEqual(h.lane.turnState('s-dsh'), { inFlight: true, cancelled: false });

    // The turn then settles in the background.
    h.settlePrompt({ stopReason: 'end_turn' });
    const outcome = await h.lane.whenTurnSettled('s-dsh');
    assert.deepEqual(outcome, { ok: true, status: 'sent', signal: 'durable_row', source: 'web' });
    assert.ok(h.events.includes('flush'));
    assert.deepEqual(h.marks, [['open', 's-dsh'], ['closed', 's-dsh']]);
    assert.equal(h.lane.turnState('s-dsh'), null);
    // Settled: a later caller is answered immediately.
    assert.equal(await h.lane.whenTurnSettled('s-dsh'), null);
  });

  test('a JSON-RPC turn failure is stored failed after the settle, and records a dsh_turn_failed row', async () => {
    const h = harness();
    const promise = sendSend(h);
    // The write was confirmed, so the delivery itself is `sent` — the failure arrives during the turn.
    assert.deepEqual(await promise, { ok: true, status: 'sent', signal: 'durable_row', source: 'web' });

    const error = new Error('Insufficient Balance');
    error.code = 'acp_turn_failed';
    h.failPrompt(error);
    const outcome = await h.lane.whenTurnSettled('s-dsh');
    assert.equal(outcome.ok, false);
    assert.equal(outcome.status, 'failed');
    assert.equal(outcome.code, 'dsh_turn_failed');
    assert.equal(outcome.message, 'Insufficient Balance');
    assert.deepEqual(h.statuses.map((s) => s.status), ['received', 'durable_user_message_seen', 'failed']);
    assert.equal(h.transcript.rows.at(-1).type, 'failed');
    assert.equal(h.transcript.rows.at(-1).message, 'Insufficient Balance');
    assert.deepEqual(h.marks, [['open', 's-dsh'], ['closed', 's-dsh']]);
  });

  test('a prompt that throws synchronously keeps the immediate failure return', async () => {
    const h = harness();
    h.client.prompt = () => { throw new Error('write refused'); };
    const result = await sendSend(h);
    assert.equal(result.ok, false);
    assert.equal(result.status, 'failed');
    assert.equal(result.code, 'dsh_turn_failed');
    assert.equal(result.message, 'write refused');
    // Nothing reached the wire, and no turn was left behind.
    assert.equal(h.lane.turnState('s-dsh'), null);
    assert.equal(await h.lane.whenTurnSettled('s-dsh'), null);
    assert.deepEqual(h.statuses.map((s) => s.status), ['received', 'failed']);
    assert.equal(h.transcript.rows.at(-1).message, 'write refused');
  });

  test('a missing runtime refuses the turn without touching the wire', async () => {
    const h = harness();
    const lane = createDshPromptLane({ getSession: () => h.session, getRuntime: () => null });
    const result = await lane.wrapDeliver(() => { throw new Error('non-ACP'); })({ sessionId: 's-dsh', text: 'x', submissionId: 'sub-9' });
    assert.equal(result.status, 'failed');
    assert.equal(result.code, 'dsh_not_running');
    assert.equal(h.promptCalls.length, 0);
    assert.equal(h.transcript.rows.length, 0);
  });
});

// --- the in-flight refusal -------------------------------------------

describe('a second Send while a turn is in flight', () => {
  test('is refused blocked/dsh_turn_in_flight and sends nothing', async () => {
    const h = harness();
    const preflight = h.lane.wrapPreflight(() => null);
    assert.equal(preflight('s-dsh', h.session, 'first'), null, 'no turn yet');
    const first = await sendSend(h);

    const verdict = preflight('s-dsh', h.session, 'second');
    assert.equal(verdict.ok, false);
    assert.equal(verdict.error, 'dsh_turn_in_flight');
    assert.equal(verdict.reason, 'dsh_turn_in_flight');
    assert.equal(verdict.retryable, true);
    assert.equal(verdict.message, TURN_IN_FLIGHT_MESSAGE);
    assert.equal(h.promptCalls.length, 1, 'nothing was sent for the refused turn');

    h.settlePrompt({ stopReason: 'end_turn' });
    await h.lane.whenTurnSettled('s-dsh');
    assert.equal(preflight('s-dsh', h.session, 'third'), null, 'the seat frees on settle');
    assert.deepEqual(first, { ok: true, status: 'sent', signal: 'durable_row', source: 'web' });
  });

  // Two preflights can pass before either delivery starts, so the delivery door is guarded
  // too. It refuses with the preflight's own shape and sends nothing.
  test('the delivery door refuses a second turn with the preflight\'s own result', async () => {
    const h = harness();
    const preflight = h.lane.wrapPreflight(() => null);
    const first = sendSend(h);
    assert.equal(h.promptCalls.length, 1);

    const second = await sendSend(h, { submissionId: 'sub-2' });
    assert.deepEqual(second, preflight('s-dsh', h.session, 'second'));
    assert.equal(second.error, 'dsh_turn_in_flight');
    assert.equal(second.retryable, true);
    assert.equal(second.message, TURN_IN_FLIGHT_MESSAGE);
    assert.equal(h.promptCalls.length, 1, 'the refused delivery sent nothing');
    assert.equal(h.transcript.rows.length, 1, 'and appended no second user row');
    assert.deepEqual(h.statuses.map((s) => s.status), ['received', 'durable_user_message_seen']);

    // Nothing had settled, so `whenTurnSettled` is still waiting on the first turn; an unknown
    // session is answered immediately.
    assert.equal(await h.lane.whenTurnSettled('no-such-session'), null);

    h.settlePromptAt(0, { stopReason: 'end_turn' });
    await h.lane.whenTurnSettled('s-dsh');
    await first;

    // The seat frees at the delivery door too.
    const third = await sendSend(h, { submissionId: 'sub-3' });
    assert.equal(third.ok, true);
    assert.equal(h.promptCalls.length, 2);
    assert.equal(h.transcript.rows.length, 2);
    h.settlePromptAt(1, { stopReason: 'end_turn' });
    await h.lane.whenTurnSettled('s-dsh');
  });
});

// --- approvals --------------------------------------------------

describe('ACP permissions become runtime approvals', () => {
  test('the tracked tool_call supplies the card and Allow answers the ACP allow-once optionId', async () => {
    const h = harness();
    h.lane.onUpdate('s-dsh', GOLDEN.toolCall);
    const pending = h.lane.onRequestPermission('s-dsh', GOLDEN.permission);
    assert.equal(typeof pending.then, 'function');

    assert.equal(h.approvals.length, 1);
    const requested = h.approvals[0];
    assert.equal(requested.approvalId, 'hook:dsh:s-dsh:toolu_1');
    assert.equal(requested.ctmSessionId, 's-dsh');
    assert.equal(requested.adapter, 'dsh');
    assert.equal(requested.toolName, 'bash');
    assert.equal(requested.toolCallId, 'toolu_1');
    assert.equal(requested.prompt, 'touch /home/user/.cache/dsh-probe-marker.txt');
    assert.deepEqual(requested.approvalOptions.map((option) => [option.optionId, option.decision]), [
      ['allow-once', 'allow_once'], ['reject-once', 'deny'],
    ]);
    assert.equal(h.lane.isPending('s-dsh'), true);

    assert.equal(h.lane.resolvePermission('s-dsh', 'allow', 'ui'), true);
    const outcome = await pending;
    assert.deepEqual(outcome, { outcome: 'selected', optionId: 'allow-once' });
    // The ACP client wraps what it resolves as `result: { outcome }` — so the frame the bridge
    // receives is byte-for-byte the golden fixture's own response.
    assert.deepEqual({ outcome }, GOLDEN.permissionResponse);
    assert.equal(h.lane.isPending('s-dsh'), false);
    assert.equal(h.lane.resolvePermission('s-dsh', 'allow', 'ui'), false, 'a second answer is a no-op');
    assert.deepEqual(h.marks, [['needs-you', 's-dsh'], ['idle', 's-dsh']]);
  });

  test('Deny answers the reject optionId, and an unmatched option set answers cancelled', async () => {
    const h = harness();
    h.lane.onUpdate('s-dsh', GOLDEN.toolCall);
    const pending = h.lane.onRequestPermission('s-dsh', GOLDEN.permission);
    assert.equal(h.lane.resolvePermission('s-dsh', 'deny', 'ui'), true);
    assert.deepEqual(await pending, { outcome: 'selected', optionId: 'reject-once' });

    // A bridge that offers nothing this decision can be expressed as: answered cancelled, never
    // invented (— exactly one answer per request).
    const other = harness();
    other.lane.onUpdate('s-dsh', GOLDEN.toolCall);
    const unknown = other.lane.onRequestPermission('s-dsh', {
      toolCall: { toolCallId: 'toolu_1' },
      options: [{ optionId: 'opt-x', name: 'Whatever', kind: 'not_a_kind' }],
    });
    other.lane.resolvePermission('s-dsh', 'allow', 'ui');
    assert.deepEqual(await unknown, { outcome: 'cancelled' });
  });

  test('allow_always maps to the project-scoped allow', async () => {
    const h = harness();
    const pending = h.lane.onRequestPermission('s-dsh', {
      options: [
        { optionId: 'always', name: 'Always', kind: 'allow_always' },
        { optionId: 'once', name: 'Once', kind: 'allow_once' },
      ],
    });
    assert.deepEqual(h.approvals[0].approvalOptions.map((option) => option.decision),
      ['allow_always_project', 'allow_once']);
    h.lane.resolvePermission('s-dsh', 'allow', 'ui');
    // One-shot wins when it is on offer; the project-scoped allow is the fallback.
    assert.deepEqual(await pending, { outcome: 'selected', optionId: 'once' });
  });

  test('a permission with no tracked tool_call still registers, using the request payload', async () => {
    const h = harness();
    const pending = h.lane.onRequestPermission('s-dsh', GOLDEN.permission);
    assert.equal(h.approvals.length, 1);
    assert.equal(h.approvals[0].toolName, 'Tool call');
    assert.equal(h.approvals[0].toolCallId, 'toolu_1');
    h.lane.resolvePermission('s-dsh', 'allow', 'ui');
    assert.deepEqual(await pending, { outcome: 'selected', optionId: 'allow-once' });
  });
});

// --- the session chip -------------------------------------------------

describe('the chip goes running → needs-you → idle', () => {
  test('turn-open, waiting, idle, then closed around one turn', async () => {
    const h = harness();
    const promise = sendSend(h);
    assert.deepEqual(h.marks, [['open', 's-dsh']]);

    h.lane.onUpdate('s-dsh', GOLDEN.toolCall);
    const pending = h.lane.onRequestPermission('s-dsh', GOLDEN.permission);
    assert.deepEqual(h.marks, [['open', 's-dsh'], ['needs-you', 's-dsh']]);

    h.lane.resolvePermission('s-dsh', 'allow', 'ui');
    await pending;
    assert.deepEqual(h.marks, [['open', 's-dsh'], ['needs-you', 's-dsh'], ['idle', 's-dsh']]);
    assert.deepEqual(await promise, { ok: true, status: 'sent', signal: 'durable_row', source: 'web' });

    h.settlePrompt({ stopReason: 'end_turn' });
    await h.lane.whenTurnSettled('s-dsh');
    assert.deepEqual(h.marks, [
      ['open', 's-dsh'], ['needs-you', 's-dsh'], ['idle', 's-dsh'], ['closed', 's-dsh'],
    ]);
  });
});

// --- cancel ----------------------------------------------------

describe('cancel settles the turn and every parked permission exactly once', () => {
  test('interrupt sends session/cancel, answers the pending permission cancelled and expires its approval', async () => {
    const h = harness();
    const promise = sendSend(h);
    h.lane.onUpdate('s-dsh', GOLDEN.toolCall);
    const pending = h.lane.onRequestPermission('s-dsh', GOLDEN.permission);
    assert.equal(h.lane.isPending('s-dsh'), true);

    assert.deepEqual(h.lane.interruptOr(h.session, { ok: false, reason: 'no_pty' }), { ok: true });
    assert.deepEqual(h.cancelCalls, [{ sessionId: ACP_SESSION_ID }]);
    assert.deepEqual(await pending, { outcome: 'cancelled' });
    assert.equal(h.lane.isPending('s-dsh'), false);
    assert.deepEqual(h.resolutions, [{
      approvalId: 'hook:dsh:s-dsh:toolu_1',
      patch: {
        ctmSessionId: 's-dsh',
        status: 'expired',
        decidedBy: 'dsh-session',
        metadata: { toolCallId: 'toolu_1' },
      },
    }]);

    // Exactly once: a late decision finds nothing parked, and the settle pass before the turn ends
    // does not re-answer the record the cancel already settled.
    assert.equal(h.lane.resolvePermission('s-dsh', 'allow', 'ui'), false);
    // The delivery already answered `sent` (the write was confirmed); the cancel shows up in the
    // turn's own settle.
    assert.deepEqual(await promise, { ok: true, status: 'sent', signal: 'durable_row', source: 'web' });
    h.settlePrompt({ stopReason: 'cancelled' });
    const outcome = await h.lane.whenTurnSettled('s-dsh');
    assert.equal(outcome.ok, false);
    assert.equal(outcome.status, 'blocked');
    assert.equal(outcome.code, 'dsh_turn_cancelled');
    assert.deepEqual(h.resolutions.length, 1, 'no second resolution');
    assert.deepEqual(h.statuses.map((s) => s.status),
      ['received', 'durable_user_message_seen', 'blocked']);
  });

  test('a cancel with no turn in flight falls through to the caller\'s own path', async () => {
    const h = harness();
    assert.equal(h.lane.interruptOr(h.session, 'idle-fallback'), 'idle-fallback');
    assert.equal(h.lane.interruptOr({ id: 's-pty', type: 'session' }, 'pty-fallback'), 'pty-fallback');
    assert.equal(h.cancelCalls.length, 0);
    assert.equal(await h.lane.whenTurnSettled('s-dsh'), null);
  });

  test('a child exit settles the turn state and every parked permission, and the turn still reports', async () => {
    const h = harness();
    const promise = sendSend(h);
    h.lane.onUpdate('s-dsh', GOLDEN.toolCall);
    const pending = h.lane.onRequestPermission('s-dsh', GOLDEN.permission);
    assert.equal(h.lane.onChildExit('s-dsh'), 1);
    assert.deepEqual(await pending, { outcome: 'cancelled' });
    assert.equal(h.lane.turnState('s-dsh'), null);
    assert.equal(h.lane.onChildExit('s-dsh'), 0, 'idempotent');
    assert.deepEqual(h.resolutions.length, 1);

    // The child is gone, so its prompt promise rejects — and the background settle still lands the
    // terminal status for the turn (nothing may stay parked or silent,).
    assert.deepEqual(await promise, { ok: true, status: 'sent', signal: 'durable_row', source: 'web' });
    const error = new Error('DeepSeek Harness exited');
    error.code = 'acp_child_exited';
    h.failPrompt(error);
    const outcome = await h.lane.whenTurnSettled('s-dsh');
    assert.equal(outcome.status, 'failed');
    assert.equal(outcome.message, 'DeepSeek Harness exited');
    assert.deepEqual(h.statuses.map((s) => s.status),
      ['received', 'durable_user_message_seen', 'failed']);
    assert.deepEqual(h.resolutions.length, 1, 'still only the one resolution');
  });
});

// --- non-ACP delegation -------------------------------------

describe('non-ACP sessions fall straight through', () => {
  test('preflight, deliver and interrupt delegate with identical arguments', async () => {
    const h = harness();
    const calls = [];
    const existingDeliver = (...args) => { calls.push(['deliver', ...args]); return Promise.resolve({ ok: true }); };
    const deliver = h.lane.wrapDeliver(existingDeliver);
    const submission = { sessionId: 's-pty', text: 'hi', submissionId: 'sub-pty' };
    assert.deepEqual(await deliver(submission), { ok: true });
    assert.equal(calls[0][0], 'deliver');
    assert.equal(calls[0][1], submission, 'same object, not a copy');

    const preflightCalls = [];
    const preflight = h.lane.wrapPreflight((...args) => { preflightCalls.push(args); return { ok: true, marker: 'pty' }; });
    const ptySession = { id: 's-pty', type: 'session' };
    assert.deepEqual(preflight('s-pty', ptySession, 'hi'), { ok: true, marker: 'pty' });
    assert.deepEqual(preflightCalls[0], ['s-pty', ptySession, 'hi']);

    // Memda chat is ptyless but NOT ACP: it keeps its own path too.
    const memda = { id: 's-memda', type: 'memda' };
    assert.deepEqual(preflight('s-memda', memda, 'hi'), { ok: true, marker: 'pty' });
    assert.equal(h.lane.interruptOr(memda, 'memda-fallback'), 'memda-fallback');
    // ...and no ACP machinery ran for it.
    assert.equal(h.statuses.length, 0);
    assert.equal(h.promptCalls.length, 0);
    assert.deepEqual(h.marks, []);
  });
});

// --- the snapshot redirect --------------------------------------------

describe('an ACP snapshot request', () => {
  // handler bodies read _deps lazily, so one configure() covers the suite; register() is once-per-
  // process (the router refuses a duplicate type).
  let registered = false;
  const diagnostics = [];
  let memdaHistoryCalls = 0;

  test('answers the empty not-terminal frame and never touches the Memda history path', async () => {
    stateSync.configure({
      recordSessionDiagnostic: (sid, event, details) => diagnostics.push({ sid, event, details }),
      normalizeSnapshotScrollbackRows: (value) => Number(value) || 0,
      sendTerminalSessionUnavailableSnapshot: () => { throw new Error('unavailable frame sent'); },
      // If the ACP branch were missing, this session would take the Memda history redirect.
      isMemdaLikeSession: () => true,
      _sendMemdaSessionHistory: async () => { memdaHistoryCalls += 1; },
      _sendMemdaHistoryErrorFrame: () => {},
      _wsSend: (ws, data) => { ws.sent.push(data); },
    });
    if (!registered) { stateSync.register(); registered = true; }

    const session = { id: 's-dsh', type: 'session', transport: 'acp' };
    const ws = { readyState: 1, sent: [] };
    const ctx = { ws, getSession: (id) => (id === 's-dsh' ? session : null) };
    await dispatchWs(ctx, {
      type: 'snapshot', id: 's-dsh', cols: 80, rows: 24, scrollback: 0, clientRestoreSeq: 7,
    });

    assert.equal(ws.sent.length, 1, 'exactly one frame, nothing queued behind it');
    assert.deepEqual(JSON.parse(ws.sent[0]), {
      type: 'snapshot',
      id: 's-dsh',
      data: null,
      notTerminal: true,
      restoreSource: 'snapshot-acp-no-terminal',
      clientRestoreSeq: 7,
    });
    assert.equal(memdaHistoryCalls, 0);
    assert.deepEqual(diagnostics, []);
  });

  test('a dead socket is not written to', async () => {
    const session = { id: 's-dsh', type: 'session', transport: 'acp' };
    const ws = { readyState: 3, sent: [] };
    const ctx = { ws, getSession: (id) => (id === 's-dsh' ? session : null) };
    await dispatchWs(ctx, { type: 'snapshot', id: 's-dsh', cols: 80, rows: 24, scrollback: 0 });
    assert.deepEqual(ws.sent, []);
  });
});

// --- a deferred (asleep) restored session -------------------------------

describe('an asleep dsh session wakes instead of dropping the prompt', () => {
  function deferred(h) {
    h.session._restoreDeferred = true;
    return h;
  }

  test('the preflight wrap asks for the wake and refuses with the in-set transient blocker', () => {
    const h = deferred(harness());
    const preflight = h.lane.wrapPreflight(() => { throw new Error('non-ACP preflight reached'); });
    assert.deepEqual(preflight(h.session.id, h.session, 'hello'), {
      ok: false,
      error: 'session_resume_not_ready',
      reason: 'dsh_restore_starting',
      retryable: true,
      message: 'The DeepSeek Harness session is restarting; this message will be delivered when it is ready.',
    });
    assert.equal(h.wakes.length, 1);
    assert.equal(h.wakes[0], h.session);
    assert.deepEqual(h.promptCalls, [], 'nothing is written to a child that is not up');
  });

  test('the delivery door refuses the same way — no receipt, no prompt, no status', async () => {
    const h = deferred(harness());
    const result = await sendSend(h);
    assert.equal(result.ok, false);
    assert.equal(result.error, 'session_resume_not_ready');
    assert.equal(result.retryable, true);
    assert.equal(h.wakes.length, 1);
    assert.deepEqual(h.promptCalls, []);
    assert.deepEqual(h.statuses, []);
    assert.deepEqual(h.transcript.rows, []);
    assert.deepEqual(h.events, ['wake']);
  });

  test('a non-ACP session never takes the asleep path', () => {
    const h = harness();
    h.session.transport = 'pty';
    h.session._restoreDeferred = true;
    const preflight = h.lane.wrapPreflight((...args) => ({ ok: true, marker: 'pty', args }));
    const result = preflight('s-pty', h.session, 'hi');
    assert.equal(result.marker, 'pty');
    assert.equal(h.wakes.length, 0);
  });

  test('once the wake has started the child, the same send delivers normally', async () => {
    const h = deferred(harness());
    assert.equal((await sendSend(h, { submissionId: 'sub-1' })).ok, false);
    h.session._restoreDeferred = false; // the wake resumed the ACP session
    const result = await sendSend(h, { submissionId: 'sub-2' });
    assert.deepEqual(result, { ok: true, status: 'sent', signal: 'durable_row', source: 'web' });
    assert.equal(h.promptCalls.length, 1);
    assert.equal(h.promptCalls[0].sessionId, ACP_SESSION_ID);
    assert.equal(h.promptCalls[0].text, 'make a file');
    assert.deepEqual(h.statuses.map((s) => s.status), ['received', 'durable_user_message_seen']);
    h.settlePromptAt(0, { stopReason: 'end_turn' });
    assert.equal((await h.lane.whenTurnSettled(h.session.id)).status, 'sent');
  });

  test('a dead child settles the turn and the lane leaves no turn state behind', async () => {
    const h = harness();
    const promise = sendSend(h, { submissionId: 'sub-1' });
    assert.equal((await promise).ok, true);
    h.lane.onChildExit(h.session.id);
    assert.equal(h.lane.turnState(h.session.id), null);
    const error = new Error('DeepSeek Harness exited');
    error.code = 'acp_child_exited';
    h.failPrompt(error);
    const outcome = await h.lane.whenTurnSettled(h.session.id);
    assert.equal(outcome.status, 'failed');
    assert.equal(outcome.message, 'DeepSeek Harness exited');
    // The session is still sendable afterwards (the restart itself is the server's job).
    h.session._restoreDeferred = true;
    assert.equal((await sendSend(h, { submissionId: 'sub-2' })).error, 'session_resume_not_ready');
  });
});

// --- step 3: the completed-turn edge -------------------

describe('a settled turn reports exactly one completed-turn edge', () => {
  test('a completed turn reports the edge once, with the runtime entry configOptions', async () => {
    const h = harness();
    // The live runtime entry's option list is the only truth the observer may read.
    h.runtime.configOptions = [{ id: 'model', category: 'model', currentValue: '["anthropic","deepseek-v4p1-pro"]' }];
    assert.equal((await sendSend(h)).ok, true);
    assert.equal(h.observes.length, 0, 'nothing is observed while the turn is still running');

    h.settlePrompt({ stopReason: 'end_turn' });
    assert.equal((await h.lane.whenTurnSettled('s-dsh')).status, 'sent');

    assert.equal(h.observes.length, 1, 'exactly ONE completed-turn edge');
    assert.equal(h.observes[0].sessionId, 's-dsh');
    assert.deepEqual(h.observes[0].options, h.runtime.configOptions,
      'the runtime entry configOptions are handed over untouched');
    assert.equal(h.events.filter((event) => event === 'observe-completed-turn').length, 1);
  });

  test('a failed or cancelled turn reports no completed-turn edge (only a completed one is evidence)', async () => {
    const failed = harness();
    assert.equal((await sendSend(failed)).ok, true);
    const error = new Error('Insufficient Balance');
    error.code = 'acp_turn_failed';
    failed.failPrompt(error);
    assert.equal((await failed.lane.whenTurnSettled('s-dsh')).status, 'failed');
    assert.equal(failed.observes.length, 0, 'a failed turn is not evidence the model ran');

    const cancelled = harness();
    assert.equal((await sendSend(cancelled)).ok, true);
    cancelled.settlePrompt({ stopReason: 'cancelled' });
    assert.equal((await cancelled.lane.whenTurnSettled('s-dsh')).status, 'blocked');
    assert.equal(cancelled.observes.length, 0, 'a cancelled turn is not evidence the model ran');
  });

  test('a throwing observer never turns a completed turn into a failed one', async () => {
    const h = harness();
    // Rebuild the lane with an observer that throws: runSettle must swallow it (never fatal).
    h.runtime.configOptions = null;
    const lane = createDshPromptLane({
      getSession: () => h.session,
      getRuntime: () => h.runtime,
      storeStatus: () => {},
      markTurnOpen: () => {},
      markWaiting: () => {},
      markTurnClosed: () => {},
      observeCompletedTurn: () => { throw new Error('observer exploded'); },
      now: () => 1000,
      log: () => {},
    });
    const deliver = lane.wrapDeliver(() => { throw new Error('non-ACP deliver path reached'); });
    await deliver({ sessionId: h.session.id, text: 'go', submissionId: 'sub-1', source: 'web' });
    h.settlePrompt({ stopReason: 'end_turn' });
    const outcome = await lane.whenTurnSettled(h.session.id);
    assert.equal(outcome.status, 'sent', 'the completed turn still settles as sent');
  });
});

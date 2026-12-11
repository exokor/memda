'use strict';

// @test-inputs: ../public/index.html ../public/js/queue-remote-send.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
  buildQueueSessionImageRefPayload,
  createQueueSessionImageRefRecorder,
} = require('../lib/queue-session-image-refs');
const qrs = require('../public/js/queue-remote-send.js');
const reconcile = require('../public/js/queue-panel-submission-reconcile.js');
const queuePlan = require('../public/js/terminal-queue-plan.js');
const imageTransport = require('../public/js/terminal-image-transport.js');
const { extractFunctionSource } = require('./helpers/source-slice.js');

test('queue image refs use one stable submission identity and preserve provider order', () => {
  const payload = buildQueueSessionImageRefPayload({
    sessionId: 'session-1',
    promptText: 'inspect these [Image #1] [Image #2]',
    submittedAt: 1234,
    item: {
      id: 'queue-item-1',
      images: [
        { id: 8, filename: 'first.png' },
        { id: 9, filename: 'second.png', label: '[Image #7]' },
      ],
    },
  });

  assert.equal(payload.submissionId, 'queue:session-1:queue-item-1');
  assert.equal(payload.submittedAt, 1234);
  assert.deepEqual(payload.images.map(image => image.label), ['[Image #1]', '[Image #7]']);
});

test('queue image ref recorder deduplicates repeated delivery callbacks', async () => {
  const calls = [];
  const recorder = createQueueSessionImageRefRecorder({
    record: async payload => {
      calls.push(payload);
      return { links: payload.images, skipped: [] };
    },
    now: () => 5678,
  });
  const input = {
    sessionId: 'session-1',
    promptText: 'inspect [Image #1]',
    item: { id: 'queue-item-1', images: [{ id: 8, filename: 'first.png' }] },
  };

  const [first, second] = await Promise.all([recorder(input), recorder(input)]);
  assert.equal(calls.length, 1);
  assert.equal(first, second);
  assert.equal(calls[0].submittedAt, 5678);
  assert.deepEqual(await recorder({ sessionId: 'session-1', promptText: 'plain', item: { id: 'empty', images: [] } }), {
    skipped: 'no-images',
  });
});

test('PTY queue delivery records refs only after each successful write path', () => {
  const source = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  assert.match(source, /CTM_QUEUE_IMAGE_REF_RECORD !== '0'/);
  const setup = source.slice(
    source.indexOf('function setupQueueForSession('),
    source.indexOf('function broadcastQueueState('),
  );
  const records = [...setup.matchAll(/_recordQueuedSessionImageRefs\(sessionId, data, options\.item\)/g)]
    .map(match => match.index);
  assert.equal(records.length, 2, 'single-write and sequenced-write paths each record once');
  assert.ok(
    setup.indexOf('_writeLifecyclePty(\n        session,\n        _terminalQueueInputForProvider') < records[0],
    'single-write path records refs only after lifecycle-owned PTY write succeeds',
  );
  assert.ok(
    setup.indexOf('for (const step of plan.steps)') < records[1],
    'sequenced path records refs only after all planned PTY writes complete',
  );
});

// =================================================================================================
// The former `queue-remote-send` test file, folded in to stay under the test-file ceiling. Every case keeps its name;
// its fixtures and hooks are scoped to this describe.
// =================================================================================================
test.describe('queue-remote-send', () => {
  // The client side of the one-trip remote Queue send — public/js/queue-remote-send.js driven with a fake XHR
  // and a fake fetch, and the REAL sendQueueFromPanel (sliced from public/index.html) run in a stub scope
  // to prove a remote item is never marked sent without delivered:true and a local item is unchanged.

  const SID = '11111111-2222-4333-8444-555555555555';
  const SHA = 'c'.repeat(64);
  const HUB_NAME = SHA + '.png';
  const OWNER_PATH = '/box/images/' + HUB_NAME;
  const SESSION = { id: SID, meta: { machine: 'box-b', machineName: 'box-b' } };

  class FakeXhr {
    constructor() { this.headers = {}; this.upload = {}; FakeXhr.all.push(this); }
    open(method, url) { this.method = method; this.url = url; }
    setRequestHeader(name, value) { this.headers[name] = value; }
    send(body) {
      this.body = body;
      if (FakeXhr.autoRespond) setImmediate(() => FakeXhr.autoRespond(this));
    }
    abort() { this.aborted = true; if (this.onabort) this.onabort(); }
    progress(loaded, total) { this.upload.onprogress({ lengthComputable: true, loaded, total }); }
    respond(status, body) { this.status = status; this.responseText = JSON.stringify(body); this.onload(); }
  }
  const xhrFactory = () => new FakeXhr();
  const ok201 = (xhr) => xhr.respond(201, { ok: true, sha256: SHA, path: OWNER_PATH, filename: HUB_NAME });

  function fakeFetch(answers) {
    const calls = [];
    const fn = (url, init) => {
      calls.push({ url, init, body: init && init.body ? JSON.parse(init.body) : null });
      const next = answers.shift();
      if (typeof next === 'function') return next(url, init);
      return Promise.resolve({ status: next.status, ok: next.status >= 200 && next.status < 300, json: async () => next.body, blob: async () => next.blob });
    };
    fn.calls = calls;
    return fn;
  }

  function newItem(id = 'item-1') {
    return { id, text: 'see [Image #1]', status: 'pending', images: [{ label: '[Image #1]', filename: HUB_NAME, url: '/api/images/file/' + HUB_NAME }] };
  }

  const blob = () => new Blob([Buffer.alloc(400, 1)], { type: 'image/png' });

  test.beforeEach(() => {
    qrs._resetForTests();
    FakeXhr.all = [];
    FakeXhr.autoRespond = null;
  });

  test('attaching for a session owned elsewhere copies at once from the attach Blob; the row shows copying n% (ETA after 2 samples); success sets item.images[0].owner.sha256', async () => {
    let t = 1000;
    const attachBlob = blob();
    const rec = qrs.startCopy({ hubName: HUB_NAME, sessionId: SID, session: SESSION, blob: attachBlob, filename: 'shot.png', token: 'tok', xhrFactory, now: () => t });
    assert.equal(FakeXhr.all.length, 1, 'the copy starts at attach');
    const xhr = FakeXhr.all[0];
    assert.equal(xhr.method, 'POST');
    assert.equal(xhr.url, `/api/sessions/${SID}/images?filename=shot.png&token=tok`);
    assert.equal(xhr.body, attachBlob, 'the attach-time Blob itself, never a re-download');
    assert.equal(xhr.headers['Content-Type'], 'image/png');
    const item = newItem();
    assert.equal(qrs.rowState(item).label, 'copying image 0%');
    xhr.progress(100, 400);
    assert.equal(qrs.rowState(item).label, 'copying image 25%', 'one sample: no ETA yet');
    t += 1000;
    xhr.progress(200, 400);
    assert.equal(qrs.rowState(item).label, 'copying image 50% · ~2 s left');
    assert.equal(qrs.rowState(item).cancellable, true);
    ok201(xhr);
    const result = await rec.promise;
    assert.equal(result.ok, true);
    assert.equal(qrs.rowState(item), null);
    const owner = qrs.ownerFor(item.images[0], SID);
    assert.equal(owner.sha256, SHA);
    assert.equal(item.images[0].owner.sha256, SHA);
    assert.equal(item.images[0].owner.path, OWNER_PATH);
    assert.equal(item.images[0].owner.machine, 'box-b');
  });

  test('Send makes exactly ONE POST …/queue-send and no image request; on <box> only after 200 delivered:true', async () => {
    FakeXhr.autoRespond = ok201;
    await qrs.startCopy({ hubName: HUB_NAME, sessionId: SID, session: SESSION, blob: blob(), token: 't', xhrFactory }).promise;
    const xhrsBefore = FakeXhr.all.length;
    const fetchImpl = fakeFetch([{ status: 200, body: { ok: true, txnId: 'x', delivered: true, deliveredAt: 5, duplicate: false } }]);
    const states = [];
    const item = newItem();
    const verdict = await qrs.send({ sessionId: SID, session: SESSION, item, text: item.text, token: 't', fetchImpl, xhrFactory, onState: (s) => states.push(s) });
    assert.equal(fetchImpl.calls.length, 1);
    assert.ok(fetchImpl.calls[0].url.startsWith(`/api/sessions/${SID}/queue-send?`));
    assert.equal(FakeXhr.all.length, xhrsBefore, 'no image request at Send');
    const body = fetchImpl.calls[0].body;
    assert.match(body.txnId, /^qs:item-1:1-[a-z0-9]+$/);
    assert.deepEqual(body.images, [{ sha256: SHA, ext: 'png', label: '[Image #1]' }]);
    assert.equal(body.includeEnter, true);
    assert.equal(body.text, 'see [Image #1]');
    assert.deepEqual(states, ['sending', 'on-box']);
    assert.equal(verdict.delivered, true);
    assert.equal(verdict.outcome, 'on-box');
  });

  test('a 200 without delivered:true is never on-box', async () => {
    FakeXhr.autoRespond = ok201;
    await qrs.startCopy({ hubName: HUB_NAME, sessionId: SID, session: SESSION, blob: blob(), xhrFactory }).promise;
    const verdict = await qrs.send({ sessionId: SID, session: SESSION, item: newItem(), fetchImpl: fakeFetch([{ status: 200, body: { ok: true } }]), xhrFactory });
    assert.equal(verdict.delivered, false);
    assert.equal(verdict.outcome, 'unknown');
  });

  test('the owner lost the image → 409 image_missing → the client copies exactly that image and repeats with the SAME txnId → 200', async () => {
    FakeXhr.autoRespond = ok201;
    await qrs.startCopy({ hubName: HUB_NAME, sessionId: SID, session: SESSION, blob: blob(), xhrFactory }).promise;
    const fetchImpl = fakeFetch([
      { status: 409, body: { ok: false, code: 'image_missing', missing: [SHA] } },
      { status: 200, body: { ok: true, delivered: true, duplicate: false } },
    ]);
    const verdict = await qrs.send({ sessionId: SID, session: SESSION, item: newItem(), fetchImpl, xhrFactory });
    assert.equal(verdict.delivered, true);
    assert.equal(FakeXhr.all.length, 2, 'one attach copy + exactly one re-copy');
    assert.deepEqual(fetchImpl.calls.map(c => c.url.split('?')[0]), [`/api/sessions/${SID}/queue-send`, `/api/sessions/${SID}/queue-send`], 'the kept Blob is re-sent; the hub is not asked for bytes');
    assert.equal(fetchImpl.calls[0].body.txnId, fetchImpl.calls[1].body.txnId);
  });

  test('have/want after a reload: no attach record, a 64-hex hub name asks the owner first and copies only on image_missing', async () => {
    FakeXhr.autoRespond = ok201;
    const fetchImpl = fakeFetch([
      { status: 409, body: { ok: false, code: 'image_missing', missing: [SHA] } },
      { status: 200, blob: blob() },
      { status: 200, body: { ok: true, delivered: true } },
    ]);
    const verdict = await qrs.send({ sessionId: SID, session: SESSION, item: newItem(), fetchImpl, xhrFactory });
    assert.equal(verdict.delivered, true);
    assert.deepEqual(fetchImpl.calls.map(c => c.url.split('?')[0]), [`/api/sessions/${SID}/queue-send`, '/api/images/file/' + HUB_NAME, `/api/sessions/${SID}/queue-send`]);
    assert.equal(FakeXhr.all.length, 1);
  });

  test('a second image_missing gives up with not-sent image_missing (one round only)', async () => {
    FakeXhr.autoRespond = ok201;
    await qrs.startCopy({ hubName: HUB_NAME, sessionId: SID, session: SESSION, blob: blob(), xhrFactory }).promise;
    const missing = { status: 409, body: { ok: false, code: 'image_missing', missing: [SHA] } };
    const fetchImpl = fakeFetch([missing, missing, missing]);
    const verdict = await qrs.send({ sessionId: SID, session: SESSION, item: newItem(), fetchImpl, xhrFactory });
    assert.equal(verdict.outcome, 'not-sent');
    assert.equal(verdict.code, 'image_missing');
    assert.equal(fetchImpl.calls.length, 2);
  });

  test('the owner never answering → after the client budget the item is delivery unknown with recovery review, and nothing is re-sent', async () => {
    FakeXhr.autoRespond = ok201;
    await qrs.startCopy({ hubName: HUB_NAME, sessionId: SID, session: SESSION, blob: blob(), xhrFactory }).promise;
    const fetchImpl = fakeFetch([() => new Promise(() => {})]);
    const states = [];
    const item = newItem();
    // An injected clock: the budget timer is fired by the test, never waited for.
    const timers = [];
    const setTimeoutFn = (fn, ms) => { timers.push({ fn, ms }); return timers.length; };
    const sending = qrs.send({ sessionId: SID, session: SESSION, item, fetchImpl, xhrFactory, budgetMs: 15000, setTimeoutFn, clearTimeoutFn: () => {}, onState: (s) => states.push(s) });
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(timers.map(t => t.ms), [15000], 'one reply budget, armed when the request was written');
    timers[0].fn();
    const verdict = await sending;
    assert.equal(verdict.outcome, 'unknown');
    assert.equal(verdict.delivered, false);
    assert.deepEqual(states, ['sending', 'unknown']);
    const notice = qrs.recordAttempt(item, verdict, null, 7);
    assert.match(notice, /^Delivery unknown/);
    assert.equal(item.status, 'pending');
    assert.equal(item.lastAttempt.recoveryAction, 'review');
    assert.equal(reconcile.itemRecoveryPolicy(item), 'review');
    assert.equal(reconcile.pendingReviewItem([item]).item, item, 'the next Send is gated behind the review');
    timers.slice(1).forEach(t => t.fn()); // nothing else was scheduled; nothing re-sends
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(timers.length, 1);
    assert.equal(fetchImpl.calls.length, 1, 'never auto-retried');
  });

  test('a transport error, a 503 or in_flight is unknown; a certified no-write is not-sent (retry)', async () => {
    FakeXhr.autoRespond = ok201;
    await qrs.startCopy({ hubName: HUB_NAME, sessionId: SID, session: SESSION, blob: blob(), xhrFactory }).promise;
    const run = (answer) => qrs.send({ sessionId: SID, session: SESSION, item: newItem(), fetchImpl: fakeFetch([answer]), xhrFactory });
    assert.equal((await run(() => Promise.reject(new Error('reset')))).outcome, 'unknown');
    assert.equal((await run({ status: 503, body: { code: 'machine_unreachable' } })).outcome, 'unknown');
    assert.equal((await run({ status: 409, body: { code: 'in_flight' } })).outcome, 'unknown');
    assert.equal((await run({ status: 409, body: { code: 'target_not_ready', reason: 'PTY_WRITE_REJECTED', maybeWritten: true } })).outcome, 'unknown');
    const asleep = await run({ status: 409, body: { code: 'target_not_ready', reason: 'session_asleep' } });
    assert.equal(asleep.outcome, 'not-sent');
    assert.equal(asleep.message, 'not sent: session_asleep');
    const item = newItem();
    qrs.recordAttempt(item, asleep, null, 1);
    assert.equal(item.lastAttempt.recoveryAction, 'retry');
    assert.equal(reconcile.itemRecoveryPolicy(item), 'retry');
  });

  test('Cancel during copying aborts the XHR and leaves the item pending with no lastAttempt', async () => {
    qrs.startCopy({ hubName: HUB_NAME, sessionId: SID, session: SESSION, blob: blob(), xhrFactory }); // never answers
    const fetchImpl = fakeFetch([]);
    const item = newItem();
    const sending = qrs.send({ sessionId: SID, session: SESSION, item, fetchImpl, xhrFactory });
    await new Promise(resolve => setImmediate(resolve));
    const row = qrs.rowState(item);
    assert.equal(row.cancellable, true);
    assert.match(qrs.rowHtml(item, s => s), /data-qrs-copies="[a-f0-9]{64}\.png"[^>]*>Cancel</);
    assert.equal(qrs.cancelFromButton({ dataset: { qrsItem: item.id, qrsCopies: row.keys.join(',') } }), true);
    const verdict = await sending;
    assert.equal(FakeXhr.all[0].aborted, true);
    assert.equal(verdict.outcome, 'canceled');
    assert.equal(fetchImpl.calls.length, 0, 'the queue-send request was never written');
    assert.equal(qrs.recordAttempt(item, verdict, null, 1), '');
    assert.equal(item.status, 'pending');
    assert.equal(item.lastAttempt, undefined);
  });

  // The precopy stall
  // timer must stop once the whole body has been handed to the transport. A slow REPLY is not a stall and
  // must not abort-and-re-send the image (already fixed in public/js/ctm-uploader.js).
  function timerHarness() {
    const timers = [];
    const setTimeoutFn = (fn, ms) => { const h = { fn, ms, cleared: false }; timers.push(h); return h; };
    const clearTimeoutFn = (h) => { if (h) h.cleared = true; };
    const pending = () => timers.filter(t => !t.cleared);
    return { timers, setTimeoutFn, clearTimeoutFn, pending, fire: () => pending().forEach(t => t.fn()) };
  }

  const startStallingCopy = (clock) => qrs.startCopy({
    hubName: HUB_NAME, sessionId: SID, session: SESSION, blob: blob(), filename: 'shot.png', token: 'tok',
    xhrFactory, stallMs: 60000, setTimeoutFn: clock.setTimeoutFn, clearTimeoutFn: clock.clearTimeoutFn,
  });

  test('body fully sent, then the reply is delayed past stallMs → no abort, exactly one send', async () => {
    const clock = timerHarness();
    const rec = startStallingCopy(clock);
    const xhr = FakeXhr.all[0];
    xhr.progress(200, 400);
    xhr.progress(400, 400); // 100 %, lengthComputable
    assert.equal(typeof xhr.upload.onload, 'function', 'the upload reports body-complete');
    xhr.upload.onload();
    clock.fire(); // the reply is slow: fire whatever the copy still has armed
    assert.notEqual(xhr.aborted, true, 'a slow reply after the body is sent must not abort the copy');
    assert.equal(clock.pending().length, 0, 'no stall timer is left armed once the body is sent');
    ok201(xhr);
    const result = await rec.promise;
    assert.equal(result.ok, true);
    assert.equal(result.sha256, SHA);
    assert.equal(FakeXhr.all.length, 1, 'the body was sent exactly once — a slow reply never re-sends');
  });

  test('the natural 100 % progress + stale timer path (no onload call) does not abort', async () => {
    const clock = timerHarness();
    const rec = startStallingCopy(clock);
    const xhr = FakeXhr.all[0];
    xhr.progress(100, 400);
    xhr.progress(400, 400);
    clock.fire();
    assert.notEqual(xhr.aborted, true, 'aborted on a slow reply');
    ok201(xhr);
    assert.equal((await rec.promise).ok, true);
    assert.equal(FakeXhr.all.length, 1, 're-sent');
  });

  test('a genuine mid-body stall still aborts with image_copy_stalled', async () => {
    const clock = timerHarness();
    const rec = startStallingCopy(clock);
    const xhr = FakeXhr.all[0];
    xhr.progress(200, 400); // 50 %, then silence
    assert.equal(xhr.aborted, undefined);
    clock.fire();
    assert.equal(xhr.aborted, true, 'no progress for stallMs mid-body still aborts');
    const result = await rec.promise;
    assert.equal(result.ok, false);
    assert.equal(result.code, 'image_copy_stalled');
    assert.equal(result.retryable, true);
  });

  test('a non-lengthComputable progress keeps the stall behaviour (no early fully-sent)', async () => {
    const clock = timerHarness();
    const rec = startStallingCopy(clock);
    const xhr = FakeXhr.all[0];
    xhr.upload.onprogress({ lengthComputable: false });
    assert.equal(clock.pending().length, 1, 'a length-unknown progress still arms the stall timer');
    clock.fire();
    assert.equal(xhr.aborted, true);
    assert.equal((await rec.promise).code, 'image_copy_stalled');
  });

  test('a zero-total lengthComputable progress is not a completed body', async () => {
    const clock = timerHarness();
    const rec = startStallingCopy(clock);
    const xhr = FakeXhr.all[0];
    xhr.progress(0, 0);
    assert.equal(clock.pending().length, 1, 'a 0/0 progress is not "body fully sent"');
    clock.fire();
    assert.equal(xhr.aborted, true);
    assert.equal((await rec.promise).code, 'image_copy_stalled');
  });

  test("once the queue-send request is written the row says it can't cancel, and Cancel does nothing", async () => {
    FakeXhr.autoRespond = ok201;
    await qrs.startCopy({ hubName: HUB_NAME, sessionId: SID, session: SESSION, blob: blob(), xhrFactory }).promise;
    let answer;
    const fetchImpl = fakeFetch([() => new Promise((resolve) => { answer = resolve; })]);
    const item = newItem();
    const sending = qrs.send({ sessionId: SID, session: SESSION, item, fetchImpl, xhrFactory });
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(qrs.rowState(item), { label: "sending to box-b — can't cancel", cancellable: false, keys: [] });
    assert.doesNotMatch(qrs.rowHtml(item, s => s), /Cancel/);
    assert.equal(qrs.cancel(item.id, []), false);
    answer({ status: 200, json: async () => ({ ok: true, delivered: true }) });
    assert.equal((await sending).delivered, true);
    assert.equal(qrs.rowState(item), null);
  });

  test('budget: clamp(2·rto + 10 s, 15 s, 120 s) from tierForSession, plus the item holds', () => {
    const prior = globalThis.CTMRelayLinkState;
    try {
      globalThis.CTMRelayLinkState = { tierForSession: () => ({ tier: 'poor', rtoMs: 2200 }) };
      assert.equal(qrs.budgetFor(SESSION, 1), 15000 + 1200 + 500);
      globalThis.CTMRelayLinkState = { tierForSession: () => ({ tier: 'poor', rtoMs: 30000 }) };
      assert.equal(qrs.budgetFor(SESSION, 0), 70000 + 250);
      globalThis.CTMRelayLinkState = { tierForSession: () => ({ tier: 'down', rtoMs: 90000 }) };
      assert.equal(qrs.budgetFor(SESSION, 0), 120000 + 250);
      globalThis.CTMRelayLinkState = undefined;
      assert.equal(qrs.budgetFor(SESSION, 0), 15000 + 250, 'no estimate: the floor');
    } finally {
      globalThis.CTMRelayLinkState = prior;
    }
  });

  test('one txnId per user Send; the attempt ordinal is kept on the item', () => {
    const item = { id: 'q/1 x' };
    const first = qrs.mintTxnId(item, 36);
    const second = qrs.mintTxnId(item, 36);
    assert.equal(first, 'qs:q_1_x:1-10');
    assert.equal(second, 'qs:q_1_x:2-10');
    assert.match(first, /^[A-Za-z0-9:_-]{1,80}$/);
  });

  // ------------------------------------------------------------------------------------------------
  // The REAL sendQueueFromPanel (public/index.html), run in a stub scope.
  // ------------------------------------------------------------------------------------------------
  const dashboard = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
  const sendQueueFromPanelSrc = extractFunctionSource(dashboard, 'sendQueueFromPanel', { kind: 'function' }).text;

  function runPanel({ item, remote, remoteSend }) {
    const log = { gate: [], delays: [], submit: [], remote: [], materialize: 0, toast: [], fetch: 0 };
    const button = { disabled: false, textContent: '' };
    const items = [item];
    const scope = {
      qpItems: items, qpMode: 'manual', qpDraftLoading: false, qpCurrentSession: SID, qpEditingIdx: -1,
      _qpManualSendInFlight: null,
      state: { token: 't' },
      document: { getElementById: () => button },
      qpDraftLifetime: {
        verify: async () => true, current: () => true, finish() {},
        delay: async (owner, key, ms) => { log.delays.push(ms); return true; },
      },
      getQpSessionId: () => SID,
      toast: (message) => log.toast.push(message),
      qpItemIsQueued: () => false,
      qpItemIsPending: (i) => (i.status || 'pending') === 'pending',
      qpItemStatus: (i) => i.status || 'pending',
      qpFirstUnreadyAttachment: () => null,
      _reviewQpItems: () => false,
      qpMaybeRouteWorkflow: async () => false,
      isMemdaQueueSession: () => false,
      qpBuildDisplayText: (i) => i.text,
      _clientAgentTypeForSession: () => 'claude',
      _sendTerminalInputThroughResumeGate: (id, data) => { log.gate.push(data); return true; },
      qpItemClientMessageId: (i) => { i._submissionClientMessageId = i._submissionClientMessageId || 'cm-1'; return i._submissionClientMessageId; },
      qpSetItemStatus: (i, status, at) => { i.status = status; i.statusUpdatedAt = at; return true; },
      saveQpDraft: () => {},
      renderQpItems: () => {},
      qpReconcileSubmissionMessage: () => false,
      clearWaitingState: () => {},
      _shouldTerminalAutoFollow: () => false,
      fetch: () => { log.fetch += 1; return Promise.reject(new Error('unexpected fetch')); },
      window: {
        QueuePanelSubmissionReconcile: reconcile,
        TerminalImageTransport: imageTransport,
        TerminalQueuePlan: queuePlan,
        _ctmSessionOwnedElsewhere: () => remote,
        submitPrompt: async (id, text, options) => { log.submit.push({ id, text, options }); return { status: 'sent' }; },
        SessionImageMaterialize: { materializeImages: async () => { log.materialize += 1; return { ok: false, code: 'x' }; } },
        QueueRemoteSend: remoteSend === null ? undefined : {
          send: async (input) => { log.remote.push(input); return remoteSend; },
          recordAttempt: qrs.recordAttempt,
        },
      },
    };
    // eslint-disable-next-line no-new-func -- the page's own function, evaluated against stubs (sloppy `with` scope)
    const fn = new Function('scope', 'with (scope) { return (' + sendQueueFromPanelSrc + '); }')(scope);
    const owner = { id: SID, session: SESSION, token: 't', items, mode: 'manual', seq: 1 };
    return fn(owner, { button, loadingAtClick: false, visibleSessionAtClick: SID }).then(() => ({ log, item }));
  }

  const imageItem = () => ({ id: 'p-1', text: 'see [Image #1] now', status: 'pending', images: [{ label: '[Image #1]', path: '/hub/images/' + HUB_NAME, filename: HUB_NAME }] });

  test('a LOCAL item with an image pastes the plan in the browser exactly as before; queue-send is never used', async () => {
    const { log, item } = await runPanel({ item: imageItem(), remote: false, remoteSend: { delivered: true } });
    const plan = queuePlan.buildTerminalQueuePlan({ text: 'see [Image #1] now', images: imageItem().images, includeEnter: true });
    assert.deepEqual(log.gate, plan.steps.map(s => s.data), 'same bytes');
    assert.deepEqual(log.delays, plan.steps.filter(s => s.holdMs > 0).map(s => s.holdMs), 'same holds');
    assert.equal(log.remote.length, 0);
    assert.equal(log.submit.length, 0);
    assert.equal(log.fetch, 0);
    assert.equal(item.status, 'sent');
  });

  test('a LOCAL text item goes through submitPrompt exactly as before', async () => {
    const { log, item } = await runPanel({ item: { id: 'p-2', text: 'hello', status: 'pending', images: [] }, remote: false, remoteSend: { delivered: true } });
    assert.deepEqual(log.submit, [{ id: SID, text: 'hello', options: { source: 'queue-panel', clientMessageId: 'cm-1' } }]);
    assert.equal(log.gate.length, 0);
    assert.equal(log.remote.length, 0);
    assert.equal(item.status, 'sent');
  });

  test('(panel): a REMOTE image item is one QueueRemoteSend.send, no browser-timed paste, and sent only on delivered:true', async () => {
    const { log, item } = await runPanel({ item: imageItem(), remote: true, remoteSend: { ok: true, delivered: true, outcome: 'on-box' } });
    assert.equal(log.remote.length, 1);
    assert.equal(log.remote[0].sessionId, SID);
    assert.equal(log.remote[0].text, 'see [Image #1] now');
    assert.equal(log.gate.length, 0, 'the owner runs the plan, not the browser');
    assert.equal(log.submit.length, 0);
    assert.equal(log.materialize, 0, 'no Send-time re-download');
    assert.equal(item.status, 'sent');
  });

  test('(panel): a REMOTE send with no answer stays pending, review-gated, and is not marked sent', async () => {
    const verdict = { ok: false, delivered: false, outcome: 'unknown', code: 'no_reply', message: 'delivery unknown — no answer from box-b; check the session before resending', txnId: 'qs:p-1:1-a' };
    const { log, item } = await runPanel({ item: imageItem(), remote: true, remoteSend: verdict });
    assert.equal(item.status, 'pending');
    assert.equal(item.lastAttempt.recoveryAction, 'review');
    assert.equal(item._submissionClientMessageId, 'qs:p-1:1-a');
    assert.equal(log.gate.length, 0);
    assert.match(log.toast[0], /^Delivery unknown/);
  });

  test('the row renders the module state and the page loads the module', () => {
    const rowSrc = extractFunctionSource(dashboard, 'renderQpItems', { kind: 'function' }).text;
    assert.match(rowSrc, /window\.QueueRemoteSend\.rowHtml\(item, escHtml\)/);
    assert.match(dashboard, /<script src="js\/queue-remote-send\.js\?v=__CTM_ASSET_EPOCH__"><\/script>/);
    const uploadSrc = extractFunctionSource(dashboard, 'qpUploadImageBlob', { kind: 'function' }).text;
    assert.match(uploadSrc, /_ctmSessionOwnedElsewhere\?\.\(owner\.session\)\) window\.QueueRemoteSend\.startCopy\(\{ hubName: data\.filename/);
  });

  test('browser globals are called with the global as `this` (an unbound fetch/setTimeout throws "Illegal invocation" in a page)', async () => {
    FakeXhr.autoRespond = ok201;
    await qrs.startCopy({ hubName: HUB_NAME, sessionId: SID, session: SESSION, blob: blob(), xhrFactory }).promise;
    const realFetch = globalThis.fetch;
    const realSetTimeout = globalThis.setTimeout;
    const realClearTimeout = globalThis.clearTimeout;
    const wrongThis = [];
    try {
      globalThis.fetch = function (url) {
        if (this !== globalThis) wrongThis.push('fetch');
        return Promise.resolve({ status: 200, json: async () => ({ ok: true, delivered: true }), url });
      };
      globalThis.setTimeout = function (fn, ms) { if (this !== globalThis) wrongThis.push('setTimeout'); return realSetTimeout(fn, ms); };
      globalThis.clearTimeout = function (h) { if (this !== globalThis) wrongThis.push('clearTimeout'); return realClearTimeout(h); };
      const verdict = await qrs.send({ sessionId: SID, session: SESSION, item: newItem(), xhrFactory });
      assert.equal(verdict.delivered, true);
    } finally {
      globalThis.fetch = realFetch;
      globalThis.setTimeout = realSetTimeout;
      globalThis.clearTimeout = realClearTimeout;
    }
    assert.deepEqual(wrongThis, []);
  });
});

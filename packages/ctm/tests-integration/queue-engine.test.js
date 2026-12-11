'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const db = require('../db');
const queueEngine = require('../queue-engine');
// Drives the real queue-draft GET. api-prompts must be bound to THIS
// queue-engine module instance, so it is loaded here at file load: the
// CTM_QUEUE_STRAND_REPAIR test below deletes the queue-engine require-cache
// entry, and a later `require` would hand api-prompts a second, empty engine
// whose live map never sees the queue the test creates.
const api = require('../api-prompts');
const tempDb = require('../tests/helpers/temp-db');
const { waitFor } = require('../../../tools/wait-for');
const {
  deferQueueSend,
  mayResumeStoredQueueSend,
  queueSendDeferral,
} = require('../lib/queue-send-admission');

function initTempDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-queue-engine-'));
  tempDb.cloneDb(dir, { name: "task-manager.db", dbModule: db });
  return dir;
}

function closeTempDb(dir, sessionId) {
  try { if (sessionId) queueEngine.deleteQueue(sessionId); } catch {}
  try { db.closeDb(); } catch {}
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
}

function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function waitForQueueState(sessionId, predicate) {
  return waitFor(() => {
    const state = queueEngine.getState(sessionId);
    return predicate(state) ? state : null;
  }, { label: `queue ${sessionId} state` });
}

// Causal barrier for "X did not happen": with setTimeout faked, run every timer the
// engine can arm (the waiting-retry cap is 30 000 ms, queue-engine.js:150,180; the idle
// default is 10 000 ms, queue-engine.js:503), then let the promise callbacks they start
// settle before the next macrotask.
async function runEngineTimersPast(t, ms = 30_000) {
  t.mock.timers.tick(ms);
  await new Promise(resolve => setImmediate(resolve));
}

test('queue engine waits for async session transports before auto-advancing', async () => {
  const dir = initTempDb();
  const sessionId = 'async-memda-queue';
  const sent = [];
  const releases = [];
  try {
    queueEngine.createQueue(sessionId, {
      mode: 'auto',
      items: [
        { title: 'first', text: 'first queued prompt' },
        { title: 'second', text: 'second queued prompt' },
      ],
    });
    queueEngine.setSendFn(sessionId, (text) => new Promise((resolve) => {
      sent.push(text);
      releases.push(resolve);
    }));

    const started = queueEngine.start(sessionId);
    assert.equal(started.status, 'running');
    assert.deepEqual(sent, ['first queued prompt']);
    assert.equal(started.items[0].status, 'sending');
    assert.equal(started.items[1].status, 'pending');

    releases[0]();
    const afterFirst = await waitForQueueState(sessionId, state =>
      state.items[0].status === 'sent' &&
      state.items[1].status === 'sending' &&
      sent.length === 2
    );
    assert.deepEqual(sent, ['first queued prompt', 'second queued prompt']);
    assert.equal(afterFirst.items[0].status, 'sent');
    assert.equal(afterFirst.items[1].status, 'sending');
    assert.equal(afterFirst.status, 'running');

    releases[1]();
    const done = await waitForQueueState(sessionId, state =>
      state.items[1].status === 'sent' &&
      state.status === 'done'
    );
    assert.equal(done.items[1].status, 'sent');
    assert.equal(done.status, 'done');
  } finally {
    closeTempDb(dir, sessionId);
  }
});

test('queue engine automatically retries a transient durable-admission deferral', async () => {
  const dir = initTempDb();
  const sessionId = 'durable-admission-retry';
  let attempts = 0;
  try {
    queueEngine.createQueue(sessionId, {
      mode: 'auto',
      items: [{ id: 'durable-item', title: 'durable', text: 'persist before sending' }],
    });
    queueEngine.setSendFn(sessionId, async () => {
      attempts += 1;
      if (attempts === 1) {
        throw deferQueueSend({
          code: 'envelope_persist_failed',
          reason: 'envelope_persist_failed',
          message: 'The durable receipt is temporarily busy.',
          retryAfterMs: 10,
        });
      }
    });

    queueEngine.start(sessionId);
    const done = await waitForQueueState(
      sessionId,
      state => attempts === 2 && state?.status === 'done' && state.items[0].status === 'sent',
    );
    assert.equal(attempts, 2, 'the transient failure retries without a user wake');
    assert.equal(done.status, 'done');
    assert.equal(done.items[0].status, 'sent');
  } finally {
    closeTempDb(dir, sessionId);
  }
});

test('queue engine bounds automatic durable-admission retries and leaves the item owned', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const dir = initTempDb();
  const sessionId = 'durable-admission-retry-bound';
  let attempts = 0;
  try {
    queueEngine.createQueue(sessionId, {
      mode: 'auto',
      items: [{ id: 'bounded-durable-item', title: 'durable', text: 'keep ownership' }],
    });
    queueEngine.setSendFn(sessionId, async () => {
      attempts += 1;
      throw deferQueueSend({
        code: 'envelope_persist_failed',
        reason: 'envelope_persist_failed',
        message: 'The durable receipt is temporarily busy.',
        retryAfterMs: 10,
        maxAutoRetries: 2,
      });
    });

    queueEngine.start(sessionId);
    await runEngineTimersPast(t, 0);
    assert.equal(attempts, 1, 'the initial attempt is rejected and arms the first retry');
    await runEngineTimersPast(t, 10);
    assert.equal(attempts, 2, 'first automatic retry after retryAfterMs');
    await runEngineTimersPast(t, 20);
    assert.equal(attempts, 3, 'second automatic retry after the doubled delay');
    await runEngineTimersPast(t);
    const exhausted = queueEngine.getState(sessionId);
    assert.equal(attempts, 3, 'one initial attempt plus exactly two automatic retries');
    assert.equal(exhausted.status, 'running');
    assert.equal(exhausted.items[0].status, 'pending');
    assert.equal(exhausted.waitingCode, 'envelope_persist_failed');
  } finally {
    closeTempDb(dir, sessionId);
  }
});

test('queue send deferral normalizes bounded automatic retry policy', () => {
  const parsed = queueSendDeferral(deferQueueSend({
    code: 'envelope_persist_failed',
    retryAfterMs: 25,
    maxAutoRetries: 6,
  }));
  assert.equal(parsed.retryAfterMs, 25);
  assert.equal(parsed.maxAutoRetries, 6);

  const clamped = queueSendDeferral(deferQueueSend({
    retryAfterMs: Number.MAX_SAFE_INTEGER,
    maxAutoRetries: Number.MAX_SAFE_INTEGER,
  }));
  assert.equal(clamped.retryAfterMs, 30_000);
  assert.equal(clamped.maxAutoRetries, 8);
});

test('queue retains one owned item across typed history deferral', async () => {
  const dir = initTempDb();
  const sessionId = 'typed-history-deferral';
  let attempts = 0;
  try {
    queueEngine.createQueue(sessionId, {
      mode: 'manual',
      items: [{ id: 'stable-client-id', title: 'prompt', text: 'run this' }],
    });
    queueEngine.setSendFn(sessionId, async () => {
      attempts += 1;
      if (attempts === 1) {
        throw deferQueueSend({
          code: 'history_deferred',
          message: 'History is temporarily unavailable.',
        });
      }
    });

    queueEngine.start(sessionId);
    const deferred = await waitForQueueState(sessionId, state => (
      state.items[0].status === 'pending' && state.waitingCode === 'history_deferred'
    ));
    assert.equal(deferred.items.length, 1);
    assert.equal(deferred.items[0].id, 'stable-client-id');
    assert.equal(deferred.status, 'running');

    queueEngine.wake(sessionId, 'manual-next');
    // A manual queue reaches 'done' when its last item is sent.
    const done = await waitForQueueState(sessionId, state => state.status === 'done');
    assert.equal(attempts, 2);
    assert.equal(done.items.length, 1);
    assert.equal(done.items[0].status, 'sent');
  } finally {
    closeTempDb(dir, sessionId);
  }
});

test('queue engine readiness gate holds pending items until wake', () => {
  const dir = initTempDb();
  const sessionId = 'readiness-gated-memda-queue';
  const sent = [];
  let ready = false;
  try {
    queueEngine.createQueue(sessionId, {
      mode: 'manual',
      items: [
        { title: 'blocked', text: 'send when ready' },
      ],
    });
    queueEngine.setSendFn(sessionId, (text) => {
      sent.push(text);
    });
    queueEngine.setCanSendFn(sessionId, () => ready
      ? { ok: true }
      : { ok: false, code: 'memda_busy', message: 'Queued until Memda finishes the current turn.' });

    const blocked = queueEngine.start(sessionId);
    assert.equal(blocked.status, 'running');
    assert.equal(blocked.currentIndex, -1);
    assert.deepEqual(sent, []);
    assert.equal(blocked.items[0].status, 'pending');
    assert.equal(blocked.waitingCode, 'memda_busy');
    assert.equal(blocked.waitingMessage, 'Queued until Memda finishes the current turn.');

    ready = true;
    const dispatched = queueEngine.wake(sessionId);
    assert.deepEqual(sent, ['send when ready']);
    assert.equal(dispatched.items[0].status, 'sent');
    assert.equal(dispatched.waitingCode, '');
    assert.equal(dispatched.waitingMessage, '');
  } finally {
    closeTempDb(dir, sessionId);
  }
});

test('queue engine exposes completed persisted queues for UI reconciliation without rehydrating them', () => {
  const dir = initTempDb();
  const sessionId = 'completed-persisted-queue-ledger';
  try {
    db.saveQueue(sessionId, {
      mode: 'manual',
      status: 'done',
      currentIndex: 1,
      items: [
        { id: 'done-a', type: 'inline', title: 'done a', text: 'done a', status: 'sent' },
        { id: 'done-b', type: 'inline', title: 'done b', text: 'done b', status: 'sent' },
      ],
    });

    queueEngine.init();
    assert.equal(queueEngine.getState(sessionId), null);

    const persisted = queueEngine.getPersistedState(sessionId);
    assert.equal(persisted.sessionId, sessionId);
    assert.equal(persisted.persisted, true);
    assert.equal(persisted.status, 'done');
    assert.equal(persisted.currentIndex, 1);
    assert.equal(persisted.updatedAt > 0, true);
    assert.deepEqual(persisted.items.map(i => i.status), ['sent', 'sent']);

    assert.equal(queueEngine.wake(sessionId, 'manual-next'), null);
    assert.equal(queueEngine.getState(sessionId), null);
  } finally {
    closeTempDb(dir, sessionId);
  }
});

test('queue restore reclaims only history-deferred sends that never opened a runtime turn', async () => {
  const dir = initTempDb();
  const strandedSessionId = 'history-deferred-without-turn';
  const completedSessionId = 'history-deferred-with-turn';
  const ordinarySessionId = 'ordinary-completed-queue';
  const strandedItemId = 'stranded-client-message';
  const completedItemId = 'completed-client-message';
  try {
    const deferredItem = (id) => ({
      id,
      type: 'inline',
      title: 'deferred prompt',
      text: 'run the deferred prompt',
      status: 'sent',
      metadata: { origin: 'history_deferred', clientMessageId: id },
    });
    db.saveQueue(strandedSessionId, {
      mode: 'auto', status: 'done', currentIndex: 0,
      items: [deferredItem(strandedItemId)],
    });
    db.saveQueue(completedSessionId, {
      mode: 'auto', status: 'done', currentIndex: 0,
      items: [deferredItem(completedItemId)],
    });
    db.saveQueue(ordinarySessionId, {
      mode: 'auto', status: 'done', currentIndex: 0,
      items: [{ ...deferredItem('ordinary-item'), metadata: { origin: 'composer' } }],
    });
    db.upsertRuntimeTurn({
      ctmSessionId: completedSessionId,
      turnId: completedItemId,
      status: 'closed',
      openedAtMs: Date.now() - 10,
      closedAtMs: Date.now(),
    });

    const recoverable = db.loadRecoverableDeferredQueues();
    assert.deepEqual(recoverable.map(row => row.sessionId), [strandedSessionId]);
    assert.deepEqual(recoverable[0].recoverableItemIds, [strandedItemId]);

    queueEngine.init();
    const repaired = queueEngine.getState(strandedSessionId);
    assert.equal(repaired.status, 'paused');
    assert.equal(repaired.currentIndex, -1);
    assert.equal(repaired.items[0].status, 'pending');
    assert.equal(queueEngine.getQueue(strandedSessionId).items[0].metadata.recoveredDeferredAdmission, true);
    assert.equal(queueEngine.getState(completedSessionId), null);
    assert.equal(queueEngine.getState(ordinarySessionId), null);

    const dispatched = [];
    queueEngine.setSendFn(strandedSessionId, async (text, options) => {
      dispatched.push({ text, item: options.item });
    });
    queueEngine.wake(strandedSessionId, 'session-ready');
    const done = await waitForQueueState(strandedSessionId, state => state.status === 'done');
    assert.equal(done.items[0].status, 'sent');
    assert.equal(dispatched.length, 1);
    assert.equal(dispatched[0].item.id, strandedItemId);
    assert.equal(dispatched[0].item.metadata.recoveredDeferredAdmission, true);
  } finally {
    closeTempDb(dir, strandedSessionId);
  }
});

test('stored queue admission resumes only typed deferrals or proven startup recovery', () => {
  assert.equal(mayResumeStoredQueueSend({
    source: 'queue',
    resultReason: 'history_deferred_queued',
  }), true);
  assert.equal(mayResumeStoredQueueSend({
    source: 'queue',
    resultReason: 'sent',
    recoveredDeferredAdmission: true,
  }), true);
  assert.equal(mayResumeStoredQueueSend({
    source: 'queue',
    resultReason: 'sent',
  }), false);
  assert.equal(mayResumeStoredQueueSend({
    source: 'composer',
    resultReason: 'history_deferred_queued',
  }), false);
});

test('queue engine appends to a running async queue without reordering', async () => {
  const dir = initTempDb();
  const sessionId = 'append-running-async-queue';
  const sent = [];
  const releases = [];
  try {
    queueEngine.createQueue(sessionId, {
      mode: 'auto',
      items: [
        { title: 'first', text: 'first prompt' },
      ],
    });
    queueEngine.setSendFn(sessionId, (text) => new Promise((resolve) => {
      sent.push(text);
      releases.push(resolve);
    }));

    queueEngine.start(sessionId);
    assert.deepEqual(sent, ['first prompt']);

    const appended = queueEngine.appendItems(sessionId, {
      mode: 'auto',
      autoStart: true,
      items: [
        { title: 'second', text: 'second prompt' },
      ],
    });
    assert.equal(appended.status, 'running');
    assert.equal(appended.items[0].status, 'sending');
    assert.equal(appended.items[1].status, 'pending');
    assert.deepEqual(sent, ['first prompt']);

    releases[0]();
    const afterFirst = await waitForQueueState(sessionId, state =>
      state.items[0].status === 'sent' &&
      state.items[1].status === 'sending' &&
      sent.length === 2
    );
    assert.deepEqual(sent, ['first prompt', 'second prompt']);
    assert.equal(afterFirst.items[1].status, 'sending');

    releases[1]();
    const done = await waitForQueueState(sessionId, state =>
      state.items[1].status === 'sent' &&
      state.status === 'done'
    );
    assert.equal(done.status, 'done');
  } finally {
    closeTempDb(dir, sessionId);
  }
});

test('queue engine keeps synchronous terminal transports immediate', () => {
  const dir = initTempDb();
  const sessionId = 'sync-terminal-queue';
  const sent = [];
  try {
    queueEngine.createQueue(sessionId, {
      mode: 'manual',
      items: [
        { title: 'terminal', text: 'queued prompt for terminal agent' },
      ],
    });
    queueEngine.setSendFn(sessionId, (text) => {
      sent.push(text);
    });

    const started = queueEngine.start(sessionId);
    assert.equal(started.status, 'done'); // last manual item sent → done
    assert.deepEqual(sent, ['queued prompt for terminal agent']);
    assert.equal(started.items[0].status, 'sent');
  } finally {
    closeTempDb(dir, sessionId);
  }
});

test('queue engine emits monotonic revisions for stale client snapshot rejection', () => {
  const dir = initTempDb();
  const sessionId = 'revisioned-queue-state';
  try {
    const initial = queueEngine.createQueue(sessionId, {
      mode: 'manual',
      items: [
        { title: 'revision', text: 'queued prompt with revision' },
      ],
    });
    queueEngine.setSendFn(sessionId, () => {});

    const started = queueEngine.start(sessionId);
    const stopped = queueEngine.stop(sessionId);

    assert.equal(initial.revision, 0);
    assert.ok(started.revision > initial.revision);
    assert.ok(stopped.revision > started.revision);
    assert.ok(stopped.updatedAt >= started.updatedAt);
  } finally {
    closeTempDb(dir, sessionId);
  }
});

test('queue engine preserves compact queued image labels for terminal sends', () => {
  const dir = initTempDb();
  const sessionId = 'image-terminal-queue';
  const sent = [];
  try {
    queueEngine.createQueue(sessionId, {
      mode: 'manual',
      items: [
        {
          title: 'image prompt',
          text: 'inspect this [Image #1]',
          images: [
            { label: '[Image #1]', filename: 'screen.png', path: '/tmp/screen.png' },
          ],
        },
      ],
    });
    queueEngine.setSendFn(sessionId, (text, options) => {
      sent.push({ text, images: options.item.images });
    });

    const started = queueEngine.start(sessionId);
    assert.equal(started.status, 'done'); // last manual item sent → done
    assert.equal(sent.length, 1);
    assert.equal(sent[0].text, 'inspect this [Image #1]');
    assert.deepEqual(sent[0].images, [{ label: '[Image #1]', filename: 'screen.png', path: '/tmp/screen.png' }]);
    assert.equal(started.items[0].status, 'sent');
  } finally {
    closeTempDb(dir, sessionId);
  }
});

test('queue engine mirrors queued prompts into runtime input envelopes', () => {
  const dir = initTempDb();
  const sessionId = 'runtime-envelope-queue';
  const sent = [];
  const sendOptions = [];
  try {
    queueEngine.createQueue(sessionId, {
      mode: 'manual',
      items: [
        {
          id: 'item-1',
          title: 'runtime mirror',
          text: 'inspect this',
          images: [
            { label: '[Image #1]', filename: 'screen.png', path: '/tmp/screen.png', mediaType: 'image/png' },
          ],
        },
      ],
    });

    let envelopes = db.listRuntimeInputEnvelopes(sessionId);
    assert.equal(envelopes.length, 1);
    assert.equal(envelopes[0].inputId, 'memda:item-1');
    assert.equal(envelopes[0].result, 'pending');
    assert.equal(envelopes[0].mode, 'mailbox');
    assert.equal(envelopes[0].source, 'queue');
    // Runtime envelopes are a payload-minimized control plane. The full text
    // and attachments still travel through the queue transport below, but are
    // never retained in the durable envelope table.
    assert.equal(envelopes[0].text, '');
    assert.deepEqual(envelopes[0].attachments, []);

    queueEngine.setSendFn(sessionId, (text, options) => {
      sent.push(text);
      sendOptions.push(options);
    });
    queueEngine.start(sessionId);

    envelopes = db.listRuntimeInputEnvelopes(sessionId);
    assert.deepEqual(sent, ['inspect this [Image #1]']);
    assert.equal(sendOptions[0].runtimeInputId, 'memda:item-1');
    assert.equal(sendOptions[0].runtimeInputEnvelope.inputId, 'memda:item-1');
    assert.equal(sendOptions[0].runtimeInputEnvelope.result, 'accepted');
    assert.equal(sendOptions[0].runtimeEnvelope, sendOptions[0].runtimeInputEnvelope);
    assert.equal(envelopes.length, 1);
    assert.equal(envelopes[0].result, 'delivered');
    assert.equal(envelopes[0].resultReason, '');
    assert.equal(envelopes[0].acceptedAtMs > 0, true);
    assert.equal(envelopes[0].deliveredAtMs > 0, true);
    assert.deepEqual(envelopes[0].metadata, {});
  } finally {
    closeTempDb(dir, sessionId);
  }
});

test('queue transport receives the first locally-created runtime input envelope before owner persistence settles', async () => {
  const dir = initTempDb();
  const sessionId = 'runtime-envelope-first-create';
  const ownerClient = require('../db-owner-client');
  const writes = [];
  let received = null;
  try {
    ownerClient.configureOwnerMutations((action, args) => {
      writes.push({ action, args });
      return Promise.resolve(undefined);
    });
    queueEngine.createQueue(sessionId, {
      mode: 'manual',
      items: [{ id: 'first-item', title: 'first', text: 'deliver this first' }],
    });
    queueEngine.setSendFn(sessionId, (_text, options) => { received = options.runtimeInputEnvelope; });

    queueEngine.start(sessionId);

    assert.ok(received, 'the first transport dispatch receives a canonical envelope immediately');
    assert.equal(received.inputId, 'memda:first-item');
    assert.equal(received.ctmSessionId, sessionId);
    assert.equal(received.result, 'accepted');
    assert.equal(received.metadata.queueItemId, 'first-item');
    await delay(0);
    assert.ok(writes.some((write) => write.action === 'upsertRuntimeInputEnvelope'));
  } finally {
    ownerClient.configureOwnerMutations(null);
    closeTempDb(dir, sessionId);
  }
});

test('queue owner submissions preserve queue-before-envelope order and log rejected detached writes', async () => {
  const dir = initTempDb();
  const sessionId = 'runtime-envelope-owner-order';
  const ownerClient = require('../db-owner-client');
  const writes = [];
  const logs = [];
  const originalLog = console.log;
  try {
    console.log = (...args) => logs.push(args.join(' '));
    ownerClient.configureOwnerMutations((action, args) => {
      writes.push({ action, args });
      if (action === 'saveQueue') return Promise.reject(new Error('owner queue rejection'));
      return Promise.resolve();
    });

    queueEngine.createQueue(sessionId, {
      mode: 'manual',
      items: [{ id: 'ordered-item', title: 'ordered', text: 'keep ordering' }],
    });

    await delay(0);
    assert.deepEqual(writes.slice(0, 2).map(write => write.action), [
      'saveQueue',
      'upsertRuntimeInputEnvelope',
    ]);
    assert.ok(logs.some(line => line.includes('queue save session=runtime-envelope-owner-order failed: owner queue rejection')));
  } finally {
    console.log = originalLog;
    ownerClient.configureOwnerMutations(null);
    closeTempDb(dir, sessionId);
  }
});

test('queue engine recovers a transient send failure on the next wake (does not strand the queue)', async () => {
  const dir = initTempDb();
  const sessionId = 'transient-fail-memda-queue';
  const sent = [];
  let attempt = 0;
  try {
    queueEngine.createQueue(sessionId, {
      mode: 'auto',
      items: [{ title: 'q1', text: 'queued while busy' }],
    });
    // First dispatch loses the race against an in-flight turn (server throws
    // "Memda is still thinking"); the second succeeds once the turn ends.
    queueEngine.setSendFn(sessionId, (text) => {
      attempt += 1;
      sent.push(text);
      if (attempt === 1) return Promise.reject(new Error('Memda is still thinking'));
      return Promise.resolve();
    });

    queueEngine.start(sessionId);
    // Let the rejected promise settle.
    const afterFail = await waitForQueueState(sessionId, state =>
      state.items[0].status === 'pending' && sent.length === 1);
    // A transient busy failure must NOT dead-end the queue: it stays running
    // (deferred/waiting), so the turn-finished wake can retry it.
    assert.equal(afterFail.status, 'running');
    assert.equal(afterFail.items[0].status, 'pending');
    let envelope = db.listRuntimeInputEnvelopes(sessionId)[0];
    assert.equal(envelope.result, 'deferred');
    assert.equal(envelope.resultReason, '');

    // Agent finishes its turn → server calls wake() → must re-dispatch.
    queueEngine.wake(sessionId);
    const done = await waitForQueueState(sessionId, state =>
      state.items[0].status === 'sent');
    assert.equal(done.items[0].status, 'sent');
    assert.equal(sent.length, 2);
    envelope = db.listRuntimeInputEnvelopes(sessionId)[0];
    assert.equal(envelope.result, 'delivered');
  } finally {
    closeTempDb(dir, sessionId);
  }
});

test('queue engine re-dispatches a restart-paused queue when the session wakes', async () => {
  const dir = initTempDb();
  const sessionId = 'restart-paused-memda-queue';
  const sent = [];
  try {
    // Persist a queue that was RUNNING with a still-pending item (the state a
    // live Memda queue is in when CTM restarts mid-turn).
    db.saveQueue(sessionId, {
      mode: 'auto',
      status: 'running',
      currentIndex: -1,
      items: [{ id: 'it1', type: 'inline', promptId: null, title: 'q1', text: 'survive the restart', status: 'pending' }],
    });
    // Restart: reload from db. Restore forces running → paused.
    queueEngine.init();
    const restored = queueEngine.getState(sessionId);
    assert.equal(restored.status, 'paused');
    assert.equal(restored.items[0].status, 'pending');

    queueEngine.setSendFn(sessionId, (text) => { sent.push(text); });

    // Session signals ready (turn finished / first idle) → wake must not leave
    // the restart-paused queue stranded.
    queueEngine.wake(sessionId);
    const done = await waitForQueueState(sessionId, state =>
      state.items[0].status === 'sent');
    assert.deepEqual(sent, ['survive the restart']);
    assert.equal(done.items[0].status, 'sent');
  } finally {
    closeTempDb(dir, sessionId);
  }
});

test('queue engine recovers an item orphaned in "sending" by a mid-turn restart', async () => {
  const dir = initTempDb();
  const sessionId = 'orphaned-sending-memda-queue';
  const sent = [];
  try {
    // The exact on-disk state when CTM dies mid-dispatch: the queue was RUNNING,
    // item[1] was already flipped to 'sending' (saveToDb persisted it) and is the
    // currentIndex. The turn that owned it died with the old process, so nothing
    // will ever resolve it. A naive restore keeps it 'sending', and both
    // sendNext() and wake() bail on a 'sending' item at currentIndex → the queue
    // is wedged forever.
    db.saveQueue(sessionId, {
      mode: 'auto',
      status: 'running',
      currentIndex: 1,
      items: [
        { id: 'a', type: 'inline', promptId: null, title: 'a', text: 'already sent', status: 'sent' },
        { id: 'b', type: 'inline', promptId: null, title: 'b', text: 'orphaned mid-send', status: 'sending' },
        { id: 'c', type: 'inline', promptId: null, title: 'c', text: 'queued behind it', status: 'pending' },
      ],
    });

    queueEngine.init();
    const restored = queueEngine.getState(sessionId);
    // The orphaned 'sending' item must be requeued so the queue can make progress.
    assert.equal(restored.items[1].status, 'pending', 'orphaned sending item reset to pending');
    assert.equal(restored.status, 'paused', 'restart-restore is a system pause');

    // Model the real Memda transport: async, resolving when the turn ends.
    const releases = [];
    queueEngine.setSendFn(sessionId, (text) => new Promise((resolve) => {
      sent.push(text);
      releases.push(resolve);
    }));

    // Session ready → wake must re-dispatch the recovered item first.
    queueEngine.wake(sessionId);
    await waitForQueueState(sessionId, state =>
      state.items[1].status === 'sending' && sent.length === 1);
    assert.deepEqual(sent, ['orphaned mid-send'], 'recovered item dispatches first');

    // Finishing its turn must let the queue advance to the item behind it —
    // proving the queue is no longer wedged.
    releases[0]();
    const done = await waitForQueueState(sessionId, state =>
      state.items[1].status === 'sent' && state.items[2].status === 'sending' && sent.length === 2);
    assert.deepEqual(sent, ['orphaned mid-send', 'queued behind it']);
    assert.equal(done.items[0].status, 'sent');
  } finally {
    closeTempDb(dir, sessionId);
  }
});

test('queue engine recovers a "sending" item stranded in-process when its turn ends without resolving the send promise', async () => {
  const dir = initTempDb();
  const sessionId = 'stranded-sending-in-process';
  const sent = [];
  try {
    queueEngine.createQueue(sessionId, {
      mode: 'manual',
      items: [
        { id: 'a', title: 'a', text: 'dispatched but completion lost' },
        { id: 'b', title: 'b', text: 'queued behind it' },
      ],
    });
    // A transport whose promise NEVER resolves models the real wedge: the turn
    // ran and ended, but the queue's single completion path — the _sendFn
    // promise's .then(completeAsyncSend) — was dropped (a guard race: queue
    // object swapped, currentIndex moved, status changed under it). With only the
    // promise path, item[0] is stuck 'sending' and sendNext()/wake() bail on it,
    // so item[1] can NEVER dispatch — the queue is wedged in-process until a
    // restart.
    queueEngine.setSendFn(sessionId, (text) => new Promise(() => { sent.push(text); }));

    queueEngine.start(sessionId);
    assert.deepEqual(sent, ['dispatched but completion lost']);
    let state = queueEngine.getState(sessionId);
    assert.equal(state.items[0].status, 'sending');
    assert.equal(state.items[1].status, 'pending');

    // The server fires this authoritative signal from handleMemdaMessage's
    // finally — the turn that owned item[0] has ENDED, so no turn is running and
    // a still-'sending' item is definitionally orphaned. wake() must resolve it
    // and advance the queue instead of bailing on it forever.
    queueEngine.wake(sessionId, 'memda-turn-finished');

    state = await waitForQueueState(sessionId, s =>
      s.items[0].status === 'sent' && s.items[1].status === 'sending' && sent.length === 2);
    assert.equal(state.items[0].status, 'sent', 'orphaned sending item resolved on turn-finished');
    assert.deepEqual(sent, ['dispatched but completion lost', 'queued behind it'], 'queue advances, not wedged');
  } finally {
    closeTempDb(dir, sessionId);
  }
});

test('queue engine does NOT prematurely resolve a genuinely in-flight item on a non-turn-finished wake', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const dir = initTempDb();
  const sessionId = 'inflight-not-resolved';
  const sent = [];
  const releases = [];
  try {
    queueEngine.createQueue(sessionId, {
      mode: 'manual',
      items: [
        { id: 'a', title: 'a', text: 'genuinely in flight' },
        { id: 'b', title: 'b', text: 'should wait' },
      ],
    });
    queueEngine.setSendFn(sessionId, (text) => new Promise((resolve) => {
      sent.push(text);
      releases.push(resolve);
    }));

    queueEngine.start(sessionId);
    assert.deepEqual(sent, ['genuinely in flight']);
    assert.equal(queueEngine.getState(sessionId).items[0].status, 'sending');

    // A readiness/append wake while a turn is truly running must NOT mark the
    // in-flight item sent or dispatch the next — only the turn-finished signal may.
    queueEngine.wake(sessionId, 'memda-ready');
    queueEngine.wake(sessionId, 'append');
    await runEngineTimersPast(t);
    const state = queueEngine.getState(sessionId);
    assert.equal(state.items[0].status, 'sending', 'in-flight item stays sending');
    assert.equal(state.items[1].status, 'pending', 'next item stays pending');
    assert.deepEqual(sent, ['genuinely in flight'], 'no premature second dispatch');
  } finally {
    closeTempDb(dir, sessionId);
  }
});

test('queue engine manual-next recovers a stranded sending item only after the target is idle', async () => {
  const dir = initTempDb();
  const sessionId = 'manual-next-recovers-idle-memda';
  const sent = [];
  let inFlight = true;
  try {
    queueEngine.createQueue(sessionId, {
      mode: 'manual',
      items: [
        { id: 'a', title: 'a', text: 'accepted prompt' },
        { id: 'b', title: 'b', text: 'next queued prompt' },
      ],
    });
    queueEngine.setSendFn(sessionId, (text) => new Promise(() => {
      sent.push(text);
    }));
    queueEngine.setCanRecoverSendingFn(sessionId, () => inFlight
      ? { ok: false, code: 'memda_busy', message: 'Memda is still running the queued turn.' }
      : { ok: true, code: 'memda_idle' });

    queueEngine.start(sessionId);
    assert.deepEqual(sent, ['accepted prompt']);

    let state = queueEngine.wake(sessionId, 'manual-next');
    assert.equal(state.items[0].status, 'sending', 'busy target must not be recovered');
    assert.equal(state.items[1].status, 'pending', 'next item must stay queued while busy');
    assert.equal(state.waitingCode, 'memda_busy');
    assert.deepEqual(sent, ['accepted prompt']);

    inFlight = false;
    state = queueEngine.wake(sessionId, 'manual-next');
    assert.equal(state.items[0].status, 'sent', 'idle target proves sending item is orphaned');
    assert.equal(state.items[1].status, 'sending', 'manual-next advances to the next queued item');
    assert.deepEqual(sent, ['accepted prompt', 'next queued prompt']);
  } finally {
    closeTempDb(dir, sessionId);
  }
});

test('queue engine appendItems dedupes by id so a re-send does not duplicate-dispatch the same message', async () => {
  const dir = initTempDb();
  const sessionId = 'append-dedupe-memda';
  try {
    // The Memda "Send Queue" path posts ALL pending items via appendItems. A user
    // who re-clicks Send (because it looks stuck) re-posts the SAME items. Without
    // dedup, appendItems blindly pushes them again → the same message dispatches
    // multiple times.
    queueEngine.appendItems(sessionId, { mode: 'manual', items: [
      { id: 'a', title: 'a', text: 'item A' },
      { id: 'b', title: 'b', text: 'item B' },
    ]});
    // Re-send (identical ids).
    queueEngine.appendItems(sessionId, { mode: 'manual', items: [
      { id: 'a', title: 'a', text: 'item A' },
      { id: 'b', title: 'b', text: 'item B' },
    ]});
    let st = queueEngine.getState(sessionId);
    assert.deepEqual(st.items.map(i => i.id), ['a', 'b'], 're-send must not duplicate already-queued items');

    // A genuinely new item still appends.
    queueEngine.appendItems(sessionId, { mode: 'manual', items: [
      { id: 'a', title: 'a', text: 'item A' },
      { id: 'c', title: 'c', text: 'item C' },
    ]});
    st = queueEngine.getState(sessionId);
    assert.deepEqual(st.items.map(i => i.id), ['a', 'b', 'c'], 'new id appends; existing ids skipped');

    // Editing a still-pending item and re-sending updates it in place (not dropped).
    queueEngine.appendItems(sessionId, { mode: 'manual', items: [
      { id: 'b', title: 'b', text: 'item B EDITED' },
    ]});
    st = queueEngine.getState(sessionId);
    assert.deepEqual(st.items.map(i => i.id), ['a', 'b', 'c'], 'edit re-send does not duplicate');
    assert.equal(st.items.find(i => i.id === 'b').text, 'item B EDITED', 'pending item edit applied in place');
  } finally {
    closeTempDb(dir, sessionId);
  }
});

test('queue engine re-dispatches a finished item when its id is re-posted (the "Re-send this item" path)', async () => {
  const dir = initTempDb();
  const sessionId = 'resend-finished-memda';
  const sent = [];
  try {
    // Realistic post-restart state: the queue was RUNNING when CTM exited, so
    // loadFromDb restores it 'paused' (NOT 'done') with its items left 'sent'. CTM
    // restarts often, so this is a common live state. The user clicks "Re-send this
    // item" → the panel re-posts
    // that item (same id) via appendItems. It MUST re-dispatch — the old dedupe
    // only refreshed 'pending' duplicates and silently swallowed a re-sent 'sent'
    // item, so the message never reached Memda.
    db.saveQueue(sessionId, {
      mode: 'manual',
      status: 'running',
      currentIndex: 1,
      items: [
        { id: 'a', type: 'inline', promptId: null, title: 'a', text: 'first message', status: 'sent' },
        { id: 'b', type: 'inline', promptId: null, title: 'b', text: 'second message', status: 'sent' },
      ],
    });
    queueEngine.init();
    const restored = queueEngine.getState(sessionId);
    assert.equal(restored.status, 'paused', 'restart-restore is a system pause (not done)');
    assert.deepEqual(restored.items.map(i => i.status), ['sent', 'sent']);

    queueEngine.setSendFn(sessionId, (text) => { sent.push(text); return Promise.resolve(); });

    // Re-send item 'a' (same id), exactly as the "Re-send this item" button posts
    // it: an EXPLICIT resend (resend:true) so the backend re-runs the finished
    // item. A bare re-post WITHOUT this flag is a delivered-duplicate no-op (see
    // the duplicate-dispatch guard test).
    queueEngine.appendItems(sessionId, {
      resend: true,
      items: [{ id: 'a', type: 'inline', title: 'a', text: 'first message' }],
      autoStart: true,
    });

    const state = await waitForQueueState(sessionId, s =>
      s.items[0].status === 'sent' && sent.length === 1);
    assert.deepEqual(sent, ['first message'], 're-sent finished item must re-dispatch (not be swallowed)');
    assert.equal(state.items.length, 2, 're-send reuses the slot — no duplicate item');
    assert.equal(state.items[1].status, 'sent', 'the untouched finished item stays sent');
  } finally {
    closeTempDb(dir, sessionId);
  }
});

test('queue engine still does NOT re-dispatch an in-flight (sending) item re-posted with the same id', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const dir = initTempDb();
  const sessionId = 'resend-inflight-memda';
  const sent = [];
  const releases = [];
  try {
    queueEngine.createQueue(sessionId, {
      mode: 'manual',
      items: [{ id: 'a', title: 'a', text: 'in flight' }],
    });
    queueEngine.setSendFn(sessionId, (text) => new Promise((resolve) => {
      sent.push(text);
      releases.push(resolve);
    }));
    queueEngine.start(sessionId);
    assert.equal(queueEngine.getState(sessionId).items[0].status, 'sending');
    assert.deepEqual(sent, ['in flight']);

    // Re-posting the SAME id while the turn is genuinely in flight must NOT
    // dispatch a second copy (that would double-send the same turn).
    queueEngine.appendItems(sessionId, {
      items: [{ id: 'a', title: 'a', text: 'in flight' }],
      autoStart: true,
    });
    await runEngineTimersPast(t);
    assert.deepEqual(sent, ['in flight'], 'no second dispatch while sending');
    assert.equal(queueEngine.getState(sessionId).items.length, 1, 'no duplicate item');
  } finally {
    releases.forEach(r => r());
    closeTempDb(dir, sessionId);
  }
});

// Production re-attaches the session transport whenever a queue is (re)created
// (server.js setOnQueueCreated). These tests mirror that so a dispatch through a
// freshly-created queue is observable — without it, createQueue would silently
// drop the test's sendFn and a re-dispatch would go unseen (false pass).
function withDoneQueueRestore(sessionId, sent) {
  db.saveQueue(sessionId, {
    mode: 'manual',
    status: 'done',
    currentIndex: 0,
    items: [
      { id: 'a', type: 'inline', promptId: null, title: 'a', text: 'fix the alignment', status: 'sent' },
    ],
  });
  queueEngine.init();
  const attach = () => queueEngine.setSendFn(sessionId, (text) => { sent.push(text); return Promise.resolve(); });
  attach();
  queueEngine.setOnQueueCreated(() => attach()); // mirror server re-wiring on createQueue
}

test('queue engine does NOT re-dispatch a finished item on a re-post without an explicit resend flag (duplicate-dispatch guard)', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const dir = initTempDb();
  const sessionId = 'resend-guard-memda';
  const sent = [];
  try {
    // Reproduces a double-dispatch: a manual queue ran its single item to
    // completion (item 'sent', queue 'done').
    // After the turn ends, the panel re-posts its snapshot — same finished item
    // id, autoStart, but NO resend intent (a turn-finished resync, a second POST
    // from the Send click's race, or a post-restart restore). The old code reset
    // the finished item to 'pending' and re-dispatched it → a SECOND runtime turn
    // that dropped the first turn's completion. A bare re-post must be a no-op.
    withDoneQueueRestore(sessionId, sent);

    queueEngine.appendItems(sessionId, {
      items: [{ id: 'a', type: 'inline', title: 'a', text: 'fix the alignment' }],
      autoStart: true,
    });

    await runEngineTimersPast(t); // run every timer an (erroneous) dispatch could ride
    assert.deepEqual(sent, [], 'a finished item re-posted without resend must NOT re-dispatch');
    // A finished queue is not rehydrated live, so read the persisted snapshot:
    // the item must be untouched (still one 'sent' item — not reset or duplicated).
    const persisted = queueEngine.getPersistedState(sessionId);
    assert.equal(persisted.items.length, 1, 'no duplicate item');
    assert.equal(persisted.items[0].status, 'sent', 'finished item left delivered, not reset to pending');
  } finally {
    queueEngine.setOnQueueCreated(null);
    closeTempDb(dir, sessionId);
  }
});

test('queue engine re-dispatches a finished item ONLY when the re-post carries an explicit resend flag', async () => {
  const dir = initTempDb();
  const sessionId = 'resend-explicit-memda';
  const sent = [];
  try {
    // The "Re-send this item" button posts the finished item with resend:true.
    // That explicit intent — and only that — re-runs a completed item.
    withDoneQueueRestore(sessionId, sent);

    queueEngine.appendItems(sessionId, {
      resend: true,
      items: [{ id: 'a', type: 'inline', title: 'a', text: 'fix the alignment' }],
      autoStart: true,
    });

    await waitForQueueState(sessionId, () => sent.length === 1);
    assert.deepEqual(sent, ['fix the alignment'], 'explicit resend re-dispatches exactly once');
  } finally {
    queueEngine.setOnQueueCreated(null);
    closeTempDb(dir, sessionId);
  }
});

test('queue engine dedupes a finished item re-posted without resend into a PAUSED restored queue (case-4 guard)', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const dir = initTempDb();
  const sessionId = 'resend-guard-paused-memda';
  const sent = [];
  try {
    // The other re-dispatch path: a queue restored 'paused' (was running on exit)
    // with its item left 'sent'. A bare re-post (no resend) reconciles by id and
    // must NOT reset the finished item to 'pending' — that is the appendItems
    // case-4 over-eager re-send that double-dispatched.
    db.saveQueue(sessionId, {
      mode: 'manual',
      status: 'running',
      currentIndex: 0,
      items: [
        { id: 'a', type: 'inline', promptId: null, title: 'a', text: 'first message', status: 'sent' },
      ],
    });
    queueEngine.init();
    assert.equal(queueEngine.getState(sessionId).status, 'paused');
    queueEngine.setSendFn(sessionId, (text) => { sent.push(text); return Promise.resolve(); });

    queueEngine.appendItems(sessionId, {
      items: [{ id: 'a', type: 'inline', title: 'a', text: 'first message' }],
      autoStart: true,
    });

    await runEngineTimersPast(t);
    assert.deepEqual(sent, [], 'bare re-post of a finished item must not re-dispatch via case 4');
  } finally {
    closeTempDb(dir, sessionId);
  }
});

// -- merged from tests-integration/queue-engine-strand-repair.test.js
// (the two files shared ≥ 80% of their surface). Queue-engine strand
// repair. Before this: a queue system-paused by onSessionExit (session
// going away) or a non-retryable failAsyncSend never set _restorePaused, so
// it stayed 'paused' forever even after the session came back and the
// server fired ready wakes — only a user-initiated pause is supposed to be
// sticky like that. Separately, a `running` queue parked in `waiting` (e.g.
// memda_busy) had no retry path at all in manual mode; it depended entirely
// on an external wake() that might never arrive.
//
// Distinctly-named helpers below (initTempDbStrand/closeTempDbStrand/
// waitForQueueStateStrand) are this section's own copies of the source
// file's helpers — kept separate from this file's initTempDb/closeTempDb/
// waitForQueueState (different signatures: no engine param, fixed tmp
// prefix) so the merge cannot silently change the tests above. `delay` is
// byte-identical in both files and is reused as-is.

function initTempDbStrand(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDb.cloneDb(dir, { name: "task-manager.db", dbModule: db });
  return dir;
}

function closeTempDbStrand(dir, sessionId, engine) {
  try { if (sessionId) (engine || queueEngine).deleteQueue(sessionId); } catch { /* expected: best-effort teardown */ }
  try { db.closeDb(); } catch { /* expected: best-effort teardown */ }
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* expected: best-effort teardown */ }
}

function waitForQueueStateStrand(engine, sessionId, predicate) {
  return waitFor(() => {
    const state = engine.getState(sessionId);
    return predicate(state) ? state : null;
  }, { label: `queue ${sessionId} state` });
}

// ---------------------------------------------------------------------------
// System pauses (session-exit, non-retryable failure) resume on wake
// ---------------------------------------------------------------------------

test('onSessionExit system-pauses a queue with pending items, and the next wake resumes+dispatches it', async () => {
  const dir = initTempDbStrand('ctm-qe-strand-exit-');
  const sessionId = 'strand-session-exit';
  const sent = [];
  try {
    queueEngine.createQueue(sessionId, {
      mode: 'manual',
      items: [
        { title: 'first', text: 'first prompt' },
        { title: 'second', text: 'second prompt' },
      ],
    });
    queueEngine.setSendFn(sessionId, (text) => { sent.push(text); });

    // start() dispatches item0 synchronously ('sent'); manual mode does not
    // auto-advance to item1, which is left 'pending' — a live 'running' queue
    // with unsent work, exactly the shape onSessionExit is meant to catch.
    const started = queueEngine.start(sessionId);
    assert.equal(started.status, 'running');
    assert.equal(started.items[0].status, 'sent');
    assert.equal(started.items[1].status, 'pending');
    assert.deepEqual(sent, ['first prompt']);

    queueEngine.onSessionExit(sessionId);

    // System pause: the queue must stay live (findable) so a later wake can
    // resume it directly, and it must be 'paused', not deleted/dropped.
    const pausedQueue = queueEngine.getQueue(sessionId);
    assert.ok(pausedQueue, 'queue must remain live in memory after a system pause');
    assert.equal(pausedQueue.status, 'paused');

    const woke = queueEngine.wake(sessionId, 'memda-ready');
    // Manual mode dispatches exactly one item per wake/sendNext call and does
    // not auto-chain to the next; the important thing is it's no longer
    // stuck 'paused' and the pending item WAS dispatched. That was the last
    // item, so the queue is now 'done'.
    assert.equal(woke.status, 'done', 'resumed queue drained its last item, not stuck paused');
    assert.equal(woke.items[1].status, 'sent', 'the previously-stranded pending item was dispatched');
    assert.deepEqual(sent, ['first prompt', 'second prompt']);
  } finally {
    closeTempDbStrand(dir, sessionId);
  }
});

test('a non-retryable failAsyncSend system-pauses the queue, and the next wake retries the item', async () => {
  const dir = initTempDbStrand('ctm-qe-strand-fail-');
  const sessionId = 'strand-nonretryable-fail';
  const calls = [];
  try {
    queueEngine.createQueue(sessionId, {
      mode: 'manual',
      items: [{ title: 'only', text: 'only prompt' }],
    });
    queueEngine.setSendFn(sessionId, (text) => {
      calls.push(text);
      if (calls.length === 1) {
        // Deliberately NOT one of the RETRYABLE_SEND_FAILURE phrases
        // ("still thinking", "memda_busy", "not ready", ...) so this lands
        // in the non-retryable branch of failAsyncSend.
        return Promise.reject(new Error('permanently broken pipe'));
      }
      return undefined; // synchronous success on retry
    });

    queueEngine.start(sessionId);

    const pausedState = await waitForQueueStateStrand(queueEngine, sessionId,
      (state) => state && state.status === 'paused');
    assert.equal(pausedState.status, 'paused');
    assert.ok(pausedState.error, 'the error must stay visible in panel state');
    assert.equal(pausedState.items[0].status, 'pending', 'the failed item is rolled back to pending, not lost');

    const pausedQueue = queueEngine.getQueue(sessionId);
    assert.ok(pausedQueue, 'queue must remain live after a non-retryable-failure system pause');

    const woke = queueEngine.wake(sessionId, 'memda-ready');
    assert.equal(woke.items[0].status, 'sent', 'the retried item dispatched successfully');
    assert.ok(woke.status === 'running' || woke.status === 'done', `queue must not still be stuck 'paused', got ${woke.status}`);
    assert.deepEqual(calls, ['only prompt', 'only prompt'], 'sendFn was invoked again on retry');
  } finally {
    closeTempDbStrand(dir, sessionId);
  }
});

// ---------------------------------------------------------------------------
// A deliberate user pause() must NOT be resumed by wake()
// ---------------------------------------------------------------------------

test('a user pause() stays paused across a wake()', async () => {
  const dir = initTempDbStrand('ctm-qe-strand-userpause-');
  const sessionId = 'strand-user-pause';
  const sent = [];
  try {
    queueEngine.createQueue(sessionId, {
      mode: 'manual',
      items: [
        { title: 'first', text: 'first prompt' },
        { title: 'second', text: 'second prompt' },
      ],
    });
    queueEngine.setSendFn(sessionId, (text) => { sent.push(text); });

    queueEngine.start(sessionId);
    assert.deepEqual(sent, ['first prompt']);

    const paused = queueEngine.pause(sessionId);
    assert.equal(paused.status, 'paused');

    const woke = queueEngine.wake(sessionId, 'memda-ready');
    assert.equal(woke.status, 'paused', 'a user pause must never be auto-resumed by wake()');
    assert.equal(woke.items[1].status, 'pending', 'the queued item stays undispatched');
    assert.deepEqual(sent, ['first prompt'], 'no further dispatch happened');
  } finally {
    closeTempDbStrand(dir, sessionId);
  }
});

// ---------------------------------------------------------------------------
// A running queue parked in 'waiting' retries on its own within
// idleTimeoutMs, with no external wake() call from the test.
// ---------------------------------------------------------------------------

test('a running queue in waiting state retries within idleTimeoutMs without an external wake', async () => {
  const dir = initTempDbStrand('ctm-qe-strand-waiting-');
  const sessionId = 'strand-waiting-retry';
  const sent = [];
  const IDLE_MS = 40;
  try {
    queueEngine.createQueue(sessionId, {
      mode: 'manual',
      idleTimeoutMs: IDLE_MS,
      items: [{ title: 'only', text: 'only prompt' }],
    });
    queueEngine.setSendFn(sessionId, (text) => { sent.push(text); });

    let canSendCalls = 0;
    queueEngine.setCanSendFn(sessionId, () => {
      canSendCalls += 1;
      // Defer the first check (session "not ready yet"); allow every
      // subsequent check to pass — the second call is the self-driven retry.
      if (canSendCalls === 1) return { ok: false, code: 'target_not_ready' };
      return { ok: true };
    });

    const started = queueEngine.start(sessionId);
    assert.equal(started.status, 'running');
    assert.equal(started.waitingCode, 'target_not_ready');
    assert.deepEqual(sent, [], 'nothing dispatched yet — the queue is waiting');

    // No explicit wake() call from the test — only time passing. The
    // waiting-retry tick must fire on its own within idleTimeoutMs.
    const dispatched = await waitForQueueStateStrand(queueEngine, sessionId,
      (state) => state && state.items[0].status === 'sent');

    assert.equal(dispatched.items[0].status, 'sent', 'the waiting queue retried and dispatched on its own');
    assert.deepEqual(sent, ['only prompt']);
    assert.ok(canSendCalls >= 2, 'canSendFn must have been re-checked by the retry tick');
  } finally {
    closeTempDbStrand(dir, sessionId);
  }
});

// ---------------------------------------------------------------------------
// Flag off restores today's (strand-prone) behavior byte-for-byte.
// The flag is captured at require time, so this test busts the require cache
// with the env var set, exercises a FRESH module instance, then restores
// both the env var and the require cache so later requires are unaffected.
// ---------------------------------------------------------------------------

test('CTM_QUEUE_STRAND_REPAIR=0 restores old behavior — session-exit pause is not auto-resumed', async () => {
  const dir = initTempDbStrand('ctm-qe-strand-flagoff-');
  const sessionId = 'strand-flag-off';
  const modulePath = require.resolve('../queue-engine');
  const hadEnv = Object.prototype.hasOwnProperty.call(process.env, 'CTM_QUEUE_STRAND_REPAIR');
  const prevEnv = process.env.CTM_QUEUE_STRAND_REPAIR;
  let flagOffEngine = null;
  try {
    delete require.cache[modulePath];
    process.env.CTM_QUEUE_STRAND_REPAIR = '0';
    flagOffEngine = require('../queue-engine');

    const sent = [];
    flagOffEngine.createQueue(sessionId, {
      mode: 'manual',
      items: [
        { title: 'first', text: 'first prompt' },
        { title: 'second', text: 'second prompt' },
      ],
    });
    flagOffEngine.setSendFn(sessionId, (text) => { sent.push(text); });

    flagOffEngine.start(sessionId);
    assert.deepEqual(sent, ['first prompt']);

    flagOffEngine.onSessionExit(sessionId);

    // Old behavior: the queue is fully removed from the live map (no
    // _restorePaused, no auto-resume path) — only the DB row survives.
    assert.equal(flagOffEngine.getQueue(sessionId), null, 'old behavior deletes the live queue on session-exit pause');

    const woke = flagOffEngine.wake(sessionId, 'memda-ready');
    assert.equal(woke, null, 'wake() on a session with no live queue is a no-op under old behavior');
    assert.deepEqual(sent, ['first prompt'], 'the second item is never dispatched — old strand behavior preserved');
  } finally {
    if (hadEnv) process.env.CTM_QUEUE_STRAND_REPAIR = prevEnv;
    else delete process.env.CTM_QUEUE_STRAND_REPAIR;
    delete require.cache[modulePath];
    closeTempDbStrand(dir, sessionId, flagOffEngine);
  }
});

// A manual queue reaches 'done' when its last item is sent, through
// the same drained check sendNext/removeItem use.
test('a sync manual send of the last item finishes the queue', () => {
  const dir = initTempDb();
  const sessionId = 'manual-sync-last';
  try {
    queueEngine.createQueue(sessionId, {
      mode: 'manual',
      items: [{ id: 'only', title: 'only', text: 'only prompt' }],
    });
    queueEngine.setSendFn(sessionId, () => {});
    const state = queueEngine.start(sessionId);
    assert.equal(state.items[0].status, 'sent');
    assert.equal(state.status, 'done');
  } finally {
    closeTempDb(dir, sessionId);
  }
});

test('an async manual send of the last item finishes the queue once it resolves', async () => {
  const dir = initTempDb();
  const sessionId = 'manual-async-last';
  let release;
  try {
    queueEngine.createQueue(sessionId, {
      mode: 'manual',
      items: [{ id: 'only', title: 'only', text: 'only prompt' }],
    });
    queueEngine.setSendFn(sessionId, () => new Promise(resolve => { release = resolve; }));
    const started = queueEngine.start(sessionId);
    assert.equal(started.items[0].status, 'sending');
    assert.equal(started.status, 'running');
    release();
    const done = await waitForQueueState(sessionId, state => state.status === 'done');
    assert.equal(done.items[0].status, 'sent');
  } finally {
    closeTempDb(dir, sessionId);
  }
});

test('a manual queue with a pending item stays running after a send', async () => {
  const dir = initTempDb();
  const sessionId = 'manual-pending-left';
  try {
    queueEngine.createQueue(sessionId, {
      mode: 'manual',
      items: [
        { id: 'a', title: 'a', text: 'first prompt' },
        { id: 'b', title: 'b', text: 'second prompt' },
      ],
    });
    queueEngine.setSendFn(sessionId, () => {});
    const sync = queueEngine.start(sessionId);
    assert.equal(sync.items[0].status, 'sent');
    assert.equal(sync.items[1].status, 'pending');
    assert.equal(sync.status, 'running');

    let release;
    queueEngine.setSendFn(sessionId, () => new Promise(resolve => { release = resolve; }));
    queueEngine.appendItems(sessionId, { mode: 'manual', items: [{ id: 'c', title: 'c', text: 'third prompt' }] });
    queueEngine.wake(sessionId, 'manual-next');
    assert.equal(queueEngine.getState(sessionId).items[1].status, 'sending');
    release();
    const afterAsync = await waitForQueueState(sessionId, state => state.items[1].status === 'sent');
    assert.equal(afterAsync.items[2].status, 'pending');
    assert.equal(afterAsync.status, 'running');
  } finally {
    closeTempDb(dir, sessionId);
  }
});

test('appendItems on a drained manual queue opens a new queue for a new id and ignores a bare re-post', () => {
  const dir = initTempDb();
  const sessionId = 'manual-done-append';
  const sent = [];
  try {
    queueEngine.createQueue(sessionId, {
      mode: 'manual',
      items: [{ id: 'first', title: 'first', text: 'first prompt' }],
    });
    queueEngine.setSendFn(sessionId, (text) => { sent.push(text); });
    const done = queueEngine.start(sessionId);
    assert.equal(done.status, 'done');
    const doneQueue = queueEngine.getQueue(sessionId);

    const reposted = queueEngine.appendItems(sessionId, {
      mode: 'manual',
      items: [{ id: 'first', title: 'first', text: 'first prompt' }],
    });
    assert.equal(reposted.status, 'done');
    assert.equal(queueEngine.getQueue(sessionId), doneQueue);
    assert.deepEqual(reposted.items.map(it => it.id), ['first']);
    assert.deepEqual(sent, ['first prompt']);

    const fresh = queueEngine.appendItems(sessionId, {
      mode: 'manual',
      items: [{ id: 'second', title: 'second', text: 'second prompt' }],
    });
    assert.notEqual(queueEngine.getQueue(sessionId), doneQueue);
    assert.equal(fresh.status, 'idle');
    assert.deepEqual(fresh.items.map(it => it.id), ['second']);
    assert.equal(fresh.items[0].status, 'pending');
    assert.deepEqual(sent, ['first prompt']);
  } finally {
    closeTempDb(dir, sessionId);
  }
});

// --- getItemStatusMap is the read-only durable-status
// accessor the queue-draft GET overlays from. It must not change getState(),
// whose item shape feeds the WS queue-state broadcast.

test('getItemStatusMap exposes a driven item as sent with a real timestamp, and leaves getState untouched', () => {
  const dir = initTempDb();
  const sessionId = 'item-status-map';
  try {
    queueEngine.createQueue(sessionId, {
      mode: 'manual',
      items: [{ id: 'a', title: 'a', text: 'x' }],
    });
    queueEngine.setSendFn(sessionId, () => {});
    queueEngine.start(sessionId);

    const map = queueEngine.getItemStatusMap(sessionId);
    const entry = map.get('a');
    assert.equal(entry.status, 'sent');
    assert.equal(typeof entry.statusUpdatedAt, 'number');
    assert.ok(entry.statusUpdatedAt > 0, 'a driven item carries a real statusUpdatedAt');

    const state = queueEngine.getState(sessionId);
    assert.equal(state.items[0].status, 'sent');
    assert.equal(
      Object.prototype.hasOwnProperty.call(state.items[0], 'statusUpdatedAt'),
      false,
      'the broadcast shape must not gain statusUpdatedAt',
    );
  } finally {
    closeTempDb(dir, sessionId);
  }
});

test('getItemStatusMap returns null for a session with no in-memory queue', () => {
  const dir = initTempDb();
  try {
    assert.equal(queueEngine.getItemStatusMap('no-such-queue'), null);
  } finally {
    closeTempDb(dir);
  }
});

test('the queue-draft GET overlays durable engine status and never writes the setting', () => {
  const dir = initTempDb();
  const sessionId = 'queue-draft-overlay';
  const originalSetSetting = db.setSetting;
  try {
    db.setSetting('queue_draft_' + sessionId, {
      items: [{ id: 'a', status: 'queued', statusUpdatedAt: 1 }],
      mode: 'manual',
    });

    queueEngine.createQueue(sessionId, {
      mode: 'manual',
      items: [{ id: 'a', title: 'a', text: 'x' }],
    });
    queueEngine.setSendFn(sessionId, () => {});
    queueEngine.start(sessionId);

    const writes = [];
    db.setSetting = (key, value) => { writes.push(key); return originalSetSetting(key, value); };
    const res = {
      status: 0,
      body: '',
      writeHead(status) { this.status = status; },
      end(value = '') { this.body = String(value); },
    };
    try {
      api.handlePromptApi(
        { method: 'GET', headers: {} },
        res,
        new URL(`http://localhost/api/queue-draft/${sessionId}`),
      );
    } finally {
      db.setSetting = originalSetSetting;
    }

    assert.equal(res.status, 200);
    const payload = JSON.parse(res.body);
    assert.equal(payload.items[0].status, 'sent');
    assert.deepEqual(writes, [], 'the GET is a pure read — no setting write');
  } finally {
    db.setSetting = originalSetSetting;
    closeTempDb(dir, sessionId);
  }
});

// --- The truth table for the pure queue-draft status overlay.
// Kept in this file, next to
// the related cases, instead of a new test file (test-file-count ceiling).
const { overlayQueueDraftStatuses, OVERLAY_STATUSES } = require('../lib/queue-draft-status-overlay');

function overlayDraftWith(overrides = {}) {
  return {
    mode: 'manual',
    savedAt: 1000,
    items: [{ id: 'a', status: 'queued', statusUpdatedAt: 100, text: 'hello', images: ['i1.png'], lastAttempt: 7 }],
    ...overrides,
  };
}

test('durable sent newer than the draft is overlaid', () => {
  const draft = overlayDraftWith();
  const out = overlayQueueDraftStatuses(draft, new Map([['a', { status: 'sent', statusUpdatedAt: 500 }]]));
  assert.equal(out.items[0].status, 'sent');
  assert.equal(out.items[0].statusUpdatedAt, 500);
});

test('durable sent older than the draft statusUpdatedAt is unchanged', () => {
  const draft = overlayDraftWith();
  const out = overlayQueueDraftStatuses(draft, new Map([['a', { status: 'sent', statusUpdatedAt: 50 }]]));
  assert.equal(out.items[0], draft.items[0]);
  assert.equal(out.items[0].status, 'queued');
  assert.equal(out.items[0].statusUpdatedAt, 100);
});

test('durable pending leaves the draft status alone', () => {
  const draft = overlayDraftWith();
  const out = overlayQueueDraftStatuses(draft, new Map([['a', { status: 'pending', statusUpdatedAt: 5000 }]]));
  assert.equal(out.items[0], draft.items[0]);
  assert.equal(out.items[0].status, 'queued');
});

test('an id absent from the map is unchanged', () => {
  const draft = overlayDraftWith();
  const out = overlayQueueDraftStatuses(draft, new Map([['b', { status: 'sent', statusUpdatedAt: 5000 }]]));
  assert.equal(out.items[0], draft.items[0]);
  assert.equal(out.items[0].status, 'queued');
});

test('an item without an id is unchanged', () => {
  const draft = { mode: 'manual', items: [{ status: 'queued', statusUpdatedAt: 1, text: 'no id' }] };
  const out = overlayQueueDraftStatuses(draft, new Map([['a', { status: 'sent', statusUpdatedAt: 5000 }]]));
  assert.equal(out.items[0], draft.items[0]);
  assert.equal(out.items[0].status, 'queued');
});

test('a null statusMap deep-equals the items but returns a new array', () => {
  const draft = overlayDraftWith();
  const out = overlayQueueDraftStatuses(draft, null);
  assert.notEqual(out, draft);
  assert.notEqual(out.items, draft.items);
  assert.deepEqual(out.items, draft.items);
  assert.equal(out.items[0], draft.items[0]);
  assert.deepEqual(out, draft);
});

test('durable sending beats an older draft queued', () => {
  const draft = overlayDraftWith();
  const out = overlayQueueDraftStatuses(draft, new Map([['a', { status: 'sending', statusUpdatedAt: 200 }]]));
  assert.equal(out.items[0].status, 'sending');
  assert.equal(out.items[0].statusUpdatedAt, 200);
});

test('equal timestamps are overlaid (durable wins the tie)', () => {
  const draft = overlayDraftWith();
  const out = overlayQueueDraftStatuses(draft, new Map([['a', { status: 'failed', statusUpdatedAt: 100 }]]));
  assert.equal(out.items[0].status, 'failed');
  assert.equal(out.items[0].statusUpdatedAt, 100);
});

test('an overlaid item keeps every other field', () => {
  const draft = overlayDraftWith();
  const out = overlayQueueDraftStatuses(draft, new Map([['a', { status: 'sent', statusUpdatedAt: 500 }]]));
  assert.equal(out.items[0].text, 'hello');
  assert.deepEqual(out.items[0].images, ['i1.png']);
  assert.equal(out.items[0].lastAttempt, 7);
  assert.equal(out.items[0].id, 'a');
  assert.equal(out.mode, 'manual');
  assert.equal(out.savedAt, 1000);
});

test('a non-object draft, or one without an items array, is returned as-is', () => {
  assert.equal(overlayQueueDraftStatuses(null, new Map()), null);
  assert.equal(overlayQueueDraftStatuses(undefined, new Map()), undefined);
  const noItems = { mode: 'manual' };
  assert.equal(overlayQueueDraftStatuses(noItems, new Map([['a', { status: 'sent', statusUpdatedAt: 9 }]])), noItems);
  const badItems = { mode: 'manual', items: 'nope' };
  assert.equal(overlayQueueDraftStatuses(badItems, new Map()), badItems);
});

test('OVERLAY_STATUSES is exactly the terminal + sending set', () => {
  assert.deepEqual([...OVERLAY_STATUSES].sort(), ['failed', 'sending', 'sent', 'skipped']);
});

test('the input draft and its items are never mutated', () => {
  const draft = overlayDraftWith({
    items: [
      { id: 'a', status: 'queued', statusUpdatedAt: 100, text: 'hello', images: ['i1.png'], lastAttempt: 7 },
      { id: 'b', status: 'queued', statusUpdatedAt: 900, text: 'newer' },
      { status: 'queued', statusUpdatedAt: 1, text: 'no id' },
    ],
  });
  const before = structuredClone(draft);
  const out = overlayQueueDraftStatuses(draft, new Map([
    ['a', { status: 'sent', statusUpdatedAt: 500 }],
    ['b', { status: 'failed', statusUpdatedAt: 100 }],
  ]));
  assert.deepEqual(draft, before);
  assert.equal(out.items[0].status, 'sent');
  assert.equal(out.items[1].status, 'queued');
  assert.equal(out.items[2], draft.items[2]);
});

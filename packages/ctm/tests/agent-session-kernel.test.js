'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const kernel = require('../lib/agent-session-kernel');
const { flushOwnerMutationRollup } = require('../lib/owner-mutation-disposition');

// (flake: `landed: stderr is exactly outcomeText` in landing-rewake-watch.test.js, unit
// bundle): three tests below inject owner failures ('injected transient owner failure' /
// 'injected permanent owner failure') through the kernel's dispatch path. Those rejections are
// recorded in lib/owner-mutation-disposition.js's module-scoped failure rollup, whose 1000 ms
// unref'd timer emits ONE `[db-owner] N failures …` line via console.error. In a unit bundle both
// files share one process, so that line could flush while landing-rewake-watch.test.js's `runMain`
// had `process.stderr.write` patched and contaminate its stderr assertion. This file produced the
// failures, so this file drains them — the unref'd timer is cleared and the line is emitted here,
// before the next bundle member runs. `after` also runs for a standalone
// `run-test-suite.js tests/agent-session-kernel.test.js` run (no-op: nothing is buffered).
test.after(() => {
  flushOwnerMutationRollup();
});

test('canonicalizes provider stream messages, tools, approvals, and finals', () => {
  assert.equal(kernel.canonicalizeStreamEvent({ type: 'assistant', content: 'hello' }).type, 'message.completed');
  assert.equal(kernel.canonicalizeStreamEvent({ type: 'tool_start', toolCallId: 't1', name: 'Bash' }).type, 'tool.started');
  assert.equal(kernel.canonicalizeStreamEvent({ type: 'permission_request', approvalId: 'a1' }).type, 'approval.requested');
  const final = kernel.canonicalizeStreamEvent({ type: 'final', content: 'done' });
  assert.equal(final.type, 'message.completed');
  assert.equal(final.data.isFinal, true);
  const turn = kernel.canonicalizeStreamEvent({ type: 'turn.completed', turnId: 'turn-1', source: 'codex-app-server', fidelity: 'native' });
  assert.equal(turn.schemaVersion, 2);
  assert.equal(turn.type, 'turn.completed');
  assert.equal(turn.ids.turnId, 'turn-1');
  assert.equal(turn.source, 'codex-app-server');
  assert.equal(turn.fidelity, 'native');
  assert.equal(kernel.canonicalizeStreamEvent({ type: 'turn_complete', turnId: 'turn-legacy' }).type, 'turn.completed');
});

test('message events expose the durable transcript row id as their shared message identity', () => {
  const event = kernel.canonicalizeStreamEvent({
    id: 'p:assistant:durable-row-7',
    type: 'assistant',
    text: 'One answer, regardless of transport.',
  });
  assert.equal(event.id, 'p:assistant:durable-row-7');
  assert.equal(event.ids.messageId, 'p:assistant:durable-row-7');
  assert.equal(event.data.ids.messageId, 'p:assistant:durable-row-7');
});

test('canonical re-entry preserves provider identity fields', () => {
  const once = kernel.canonicalizeStreamEvent({
    id: 'provider-tool', type: 'tool.completed', toolCallId: 'tool-call-1', turnId: 'turn-1',
    data: { name: 'Read' },
  });
  const twice = kernel.canonicalizeStreamEvent(once);
  assert.equal(twice.ids.toolCallId, 'tool-call-1');
  assert.equal(twice.ids.turnId, 'turn-1');
});

test('id-less stream events derive identity only from the stable source tuple', () => {
  const first = kernel.canonicalizeStreamEvent({
    sessionId: 'stable-session',
    source: 'codex-json',
    type: 'assistant',
    providerRowId: 'row-9',
    content: 'first projection',
  });
  const rederived = kernel.canonicalizeStreamEvent({
    content: 'rederived projection',
    providerRowId: 'row-9',
    type: 'assistant',
    source: 'codex-json',
    sessionId: 'stable-session',
  });
  const nextRow = kernel.canonicalizeStreamEvent({
    sessionId: 'stable-session', source: 'codex-json', type: 'assistant', providerRowId: 'row-10',
  });

  assert.equal(rederived.id, first.id);
  assert.notEqual(nextRow.id, first.id);
  assert.match(first.id, /^agent-event-[a-f0-9]{20}$/);
});

test('restart re-derivation of id-less provider rows creates no duplicate durable rows', () => {
  const rows = [];
  const db = {
    appendRuntimeEvent(event) {
      const prior = rows.find((row) => row.idempotencyKey === event.idempotencyKey);
      if (prior) return prior;
      const row = { id: rows.length + 1, ...event };
      rows.push(row);
      return row;
    },
  };
  const fixture = [{ type: 'event_msg', payload: { type: 'agent_message', message: 'hello' } }];
  const first = kernel.canonicalizeProviderRecords('codex', fixture, { sessionId: 'stable-import' });
  kernel.resetSequenceCache();
  first.forEach((event) => kernel.recordCanonicalEvent(db, 'stable-import', event, { adapter: 'codex' }));

  const rederived = kernel.canonicalizeProviderRecords('codex', [
    { payload: { message: 'hello', type: 'agent_message' }, type: 'event_msg' },
  ], { sessionId: 'stable-import' });
  kernel.resetSequenceCache();
  rederived.forEach((event) => kernel.recordCanonicalEvent(db, 'stable-import', event, { adapter: 'codex' }));

  assert.deepEqual(rederived.map((event) => event.id), first.map((event) => event.id));
  assert.equal(rows.length, first.length);
  assert.ok(first.every((event) => !/^record-\d+/.test(event.id)));
});

test('stream init replays exactly the missed canonical range and reports its sequence high-water mark', () => {
  const init = kernel.buildStreamInitPayload({
    sessionId: 'provider-session',
    ctmSessionId: 'ctm-session',
    afterSeq: 2,
    events: [
      { id: 'one', seq: 1, type: 'message.completed' },
      { id: 'two', seq: 2, type: 'message.completed' },
      { id: 'three', seq: 3, type: 'tool.started' },
      { id: 'four', seq: 4, type: 'tool.completed' },
    ],
  });
  assert.deepEqual(init.events.map((event) => event.id), ['three', 'four']);
  assert.equal(init.lastSeq, 4);
  assert.equal(init.lastSeq, Math.max(...init.events.map((event) => event.seq)));
  assert.equal(init.gap, undefined);
});

test('stream init reports a canonical replay gap without inventing sequence numbers', () => {
  const init = kernel.buildStreamInitPayload({
    sessionId: 'provider-session',
    ctmSessionId: 'ctm-session',
    afterSeq: 7,
    events: [
      { id: 'nine', seq: 9, type: 'message.completed' },
      { id: 'ten', seq: 10, type: 'message.completed' },
    ],
  });
  assert.deepEqual(init.events.map((event) => event.seq), [9, 10]);
  assert.equal(init.lastSeq, 10);
  assert.equal(init.gap, 'gap_too_large');
});

test('record and replay use durable idempotency and contiguous per-session sequence', () => {
  const rows = [];
  const db = {
    // Real listRuntimeEvents filters by event_type — _canonicalRows now issues one
    // query per candidate type (the CANONICAL_EVENT_TYPE wrapper plus each input.<status>
    // literal) and relies on that filtering; a mock that ignores `opts.eventType` would return
    // the same rows once per query and multiply-count everything.
    listRuntimeEvents(sessionId, opts = {}) {
      return opts.eventType ? rows.filter((row) => row.type === opts.eventType) : rows.slice();
    },
    appendRuntimeEvent(event) {
      const prior = rows.find((row) => row.idempotencyKey === event.idempotencyKey);
      if (prior) return prior;
      const row = { id: rows.length + 1, ...event };
      rows.push(row);
      return row;
    },
  };
  kernel.resetSequenceCache();
  const one = kernel.recordCanonicalEvent(db, 's1', { id: 'm1', type: 'assistant', content: 'one' }, { adapter: 'codex' });
  const duplicate = kernel.recordCanonicalEvent(db, 's1', { id: 'm1', type: 'assistant', content: 'one' }, { adapter: 'codex' });
  const two = kernel.recordCanonicalEvent(db, 's1', { id: 'm2', type: 'assistant', content: 'two' }, { adapter: 'codex' });
  assert.equal(one.seq, 1);
  assert.equal(duplicate.seq, 1);
  assert.equal(two.seq, 2);
  const replay = kernel.replayCanonicalEvents(db, 's1', { afterSeq: 1 });
  assert.deepEqual(replay.events.map((event) => event.id), ['m2']);
  assert.equal(replay.lastSeq, 2);
  assert.equal(replay.schemaVersion, 2);
  assert.equal(replay.gap, null);
});

test('async owner persistence reserves one sequence across subscriber fan-out', async () => {
  const rows = [];
  let appendCalls = 0;
  const db = {
    // Real listRuntimeEvents filters by event_type — _canonicalRows now issues one
    // query per candidate type (the CANONICAL_EVENT_TYPE wrapper plus each input.<status>
    // literal) and relies on that filtering; a mock that ignores `opts.eventType` would return
    // the same rows once per query and multiply-count everything.
    listRuntimeEvents(sessionId, opts = {}) {
      return opts.eventType ? rows.filter((row) => row.type === opts.eventType) : rows.slice();
    },
    appendRuntimeEvent(event) {
      appendCalls += 1;
      return Promise.resolve().then(() => {
        const prior = rows.find((row) => row.idempotencyKey === event.idempotencyKey);
        if (prior) return prior;
        const row = { id: rows.length + 1, ...event };
        rows.push(row);
        return row;
      });
    },
  };
  kernel.resetSequenceCache();
  const first = kernel.recordCanonicalEvent(db, 'async-s1', { id: 'fanout-1', type: 'assistant', content: 'one' });
  const secondSubscriber = kernel.recordCanonicalEvent(db, 'async-s1', { id: 'fanout-1', type: 'assistant', content: 'one' });
  const next = kernel.recordCanonicalEvent(db, 'async-s1', { id: 'fanout-2', type: 'assistant', content: 'two' });
  assert.equal(first.seq, 1);
  assert.equal(secondSubscriber.seq, 1);
  assert.equal(next.seq, 2);
  assert.equal(appendCalls, 2);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(rows.map((row) => row.payload.event.seq), [1, 2]);
});

test('a transient owner write failure retries the same reservation and heals a mid-burst gap', async () => {
  const rows = [];
  const attempts = new Map();
  const diagnostics = [];
  const db = {
    // Real listRuntimeEvents filters by event_type — _canonicalRows now issues one
    // query per candidate type (the CANONICAL_EVENT_TYPE wrapper plus each input.<status>
    // literal) and relies on that filtering; a mock that ignores `opts.eventType` would return
    // the same rows once per query and multiply-count everything.
    listRuntimeEvents(sessionId, opts = {}) {
      return opts.eventType ? rows.filter((row) => row.type === opts.eventType) : rows.slice();
    },
    appendRuntimeEvent(event) {
      const count = (attempts.get(event.idempotencyKey) || 0) + 1;
      attempts.set(event.idempotencyKey, count);
      if (event.payload.event.id === 'retry-me' && count === 1) {
        return Promise.reject(new Error('injected transient owner failure'));
      }
      const prior = rows.find((row) => row.idempotencyKey === event.idempotencyKey);
      if (prior) return Promise.resolve(prior);
      const row = { id: rows.length + 1, ...event };
      rows.push(row);
      return Promise.resolve(row);
    },
    addSessionDiagnostic(sessionId, event, details) {
      diagnostics.push({ sessionId, event, details });
    },
  };
  kernel.resetSequenceCache();
  kernel.recordCanonicalEvent(db, 'retry-session', { id: 'first', type: 'assistant' });
  kernel.recordCanonicalEvent(db, 'retry-session', { id: 'retry-me', type: 'assistant' });
  kernel.recordCanonicalEvent(db, 'retry-session', { id: 'third', type: 'assistant' });
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));

  const replay = kernel.replayCanonicalEvents(db, 'retry-session');
  assert.deepEqual(replay.events.map((event) => event.seq), [1, 2, 3]);
  assert.equal(attempts.get('agent-ui:retry-session:retry-me'), 2);
  assert.deepEqual(diagnostics, []);
});

test('a permanent mid-burst write failure records exactly one sequence-gap diagnostic', async () => {
  const rows = [];
  const diagnostics = [];
  const db = {
    // Real listRuntimeEvents filters by event_type — _canonicalRows now issues one
    // query per candidate type (the CANONICAL_EVENT_TYPE wrapper plus each input.<status>
    // literal) and relies on that filtering; a mock that ignores `opts.eventType` would return
    // the same rows once per query and multiply-count everything.
    listRuntimeEvents(sessionId, opts = {}) {
      return opts.eventType ? rows.filter((row) => row.type === opts.eventType) : rows.slice();
    },
    appendRuntimeEvent(event) {
      if (event.payload.event.id === 'permanent-failure') {
        return Promise.reject(new Error('injected permanent owner failure'));
      }
      const row = { id: rows.length + 1, ...event };
      rows.push(row);
      return Promise.resolve(row);
    },
    addSessionDiagnostic(sessionId, event, details) {
      diagnostics.push({ sessionId, event, details });
      return { session_id: sessionId, event, ...details };
    },
  };
  kernel.resetSequenceCache();
  kernel.recordCanonicalEvent(db, 'gap-session', { id: 'first', type: 'assistant' });
  kernel.recordCanonicalEvent(db, 'gap-session', { id: 'permanent-failure', type: 'assistant' });
  kernel.recordCanonicalEvent(db, 'gap-session', { id: 'third', type: 'assistant' });
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));

  assert.deepEqual(rows.map((row) => row.payload.event.seq), [1, 3]);
  assert.equal(diagnostics.length, 1);
  assert.equal(diagnostics[0].event, 'agent-web-seq-gap');
  assert.equal(diagnostics[0].details.eventId, 'permanent-failure');
  assert.equal(diagnostics[0].details.seq, 2);
});

// While the owner worker is degraded, a sequence-gap must not dispatch ANOTHER owner
// mutation into the same wedged queue that produced the gap — that dispatch-into-
// itself is what turned 25,519 canonical-write failures into 25,518 PAIRED
// addSessionDiagnostic failures. The diagnostic must still be retrievable (from the
// injected ring-buffer fallback) — a fix that traded the storm for silence would be
// just as wrong.
test('a degraded owner client dispatches zero mutations for a sequence gap, and the diagnostic is still retrievable from the ring buffer', async () => {
  const rows = [];
  let addSessionDiagnosticCalls = 0;
  const ringBuffer = [];
  const db = {
    // Real listRuntimeEvents filters by event_type — _canonicalRows now issues one
    // query per candidate type (the CANONICAL_EVENT_TYPE wrapper plus each input.<status>
    // literal) and relies on that filtering; a mock that ignores `opts.eventType` would return
    // the same rows once per query and multiply-count everything.
    listRuntimeEvents(sessionId, opts = {}) {
      return opts.eventType ? rows.filter((row) => row.type === opts.eventType) : rows.slice();
    },
    appendRuntimeEvent(event) {
      if (event.payload.event.id === 'permanent-failure') {
        return Promise.reject(new Error('injected permanent owner failure'));
      }
      const row = { id: rows.length + 1, ...event };
      rows.push(row);
      return Promise.resolve(row);
    },
    addSessionDiagnostic(sessionId, event, details) {
      addSessionDiagnosticCalls += 1;
      return { session_id: sessionId, event, ...details };
    },
  };
  kernel.configureDegradedDiagnostics({
    isDegraded: () => true,
    recordDiagnostic: (sessionId, event, details) => { ringBuffer.push({ sessionId, event, details }); },
  });
  try {
    kernel.resetSequenceCache();
    kernel.recordCanonicalEvent(db, 'degraded-gap-session', { id: 'first', type: 'assistant' });
    kernel.recordCanonicalEvent(db, 'degraded-gap-session', { id: 'permanent-failure', type: 'assistant' });
    kernel.recordCanonicalEvent(db, 'degraded-gap-session', { id: 'third', type: 'assistant' });
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));

    // Exactly zero owner-mutation dispatches for the sequence-gap diagnostic.
    assert.equal(addSessionDiagnosticCalls, 0);

    // The diagnostic is still retrievable — from the injected ring buffer,
    // not silently dropped.
    assert.equal(ringBuffer.length, 1);
    assert.equal(ringBuffer[0].sessionId, 'degraded-gap-session');
    assert.equal(ringBuffer[0].event, 'agent-web-seq-gap');
    assert.equal(ringBuffer[0].details.eventId, 'permanent-failure');
    assert.equal(ringBuffer[0].details.seq, 2);
  } finally {
    kernel.configureDegradedDiagnostics({});
  }
});

test('native fidelity upgrades an inferred identity in place and cannot be downgraded', () => {
  const rows = [];
  let appendCalls = 0;
  const db = {
    // Real listRuntimeEvents filters by event_type — _canonicalRows now issues one
    // query per candidate type (the CANONICAL_EVENT_TYPE wrapper plus each input.<status>
    // literal) and relies on that filtering; a mock that ignores `opts.eventType` would return
    // the same rows once per query and multiply-count everything.
    listRuntimeEvents(sessionId, opts = {}) {
      return opts.eventType ? rows.filter((row) => row.type === opts.eventType) : rows.slice();
    },
    appendRuntimeEvent(event) {
      appendCalls += 1;
      const prior = rows.find((row) => row.idempotencyKey === event.idempotencyKey);
      if (!prior) {
        const row = { id: rows.length + 1, ...event };
        rows.push(row);
        return row;
      }
      if (prior.payload.event.fidelity === 'inferred' && event.payload.event.fidelity === 'native') {
        prior.payload = event.payload;
      }
      return prior;
    },
  };
  kernel.resetSequenceCache();
  const inferred = kernel.recordCanonicalEvent(db, 'fidelity-s1', {
    id: 'shared-event', type: 'tool.started', fidelity: 'inferred', data: { name: 'guessed' },
  });
  const native = kernel.recordCanonicalEvent(db, 'fidelity-s1', {
    id: 'shared-event', type: 'tool.started', fidelity: 'native', providerData: { id: 'source-1' },
    data: { name: 'Read' },
  });
  const downgrade = kernel.recordCanonicalEvent(db, 'fidelity-s1', {
    id: 'shared-event', type: 'tool.started', fidelity: 'inferred', data: { name: 'stale' },
  });

  assert.equal(inferred.seq, 1);
  assert.equal(native.seq, 1);
  assert.equal(native.fidelity, 'native');
  assert.equal(native.data.name, 'Read');
  assert.equal(downgrade.fidelity, 'native');
  assert.equal(appendCalls, 2);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].payload.event.fidelity, 'native');
});

test('durable replay and next sequence use the newest typed window beyond 5k events', () => {
  const rows = Array.from({ length: 6001 }, (_, index) => ({
    id: index + 1,
    type: 'canonical_ui_event',
    payload: { event: { id: 'large-' + (index + 1), seq: index + 1, type: 'message.completed' } },
  }));
  const db = {
    listRuntimeEvents(_sessionId, options) {
      assert.equal(options.newestFirst, true);
      // _canonicalRows queries the canonical wrapper type AND each input.<status>
      // literal separately; only the wrapper type matches anything in this fixture.
      return options.eventType === 'canonical_ui_event'
        ? rows.slice().reverse().slice(0, options.limit)
        : [];
    },
    appendRuntimeEvent(event) {
      const row = { id: rows.length + 1, ...event };
      rows.push(row);
      return row;
    },
  };
  kernel.resetSequenceCache();
  const replay = kernel.replayCanonicalEvents(db, 'large-session', { afterSeq: 5999, limit: 10 });
  assert.deepEqual(replay.events.map((event) => event.seq), [6000, 6001]);
  kernel.hydrateCanonicalEventCache('large-session', rows.map((row) => row.payload.event));
  const next = kernel.recordCanonicalEvent(db, 'large-session', { id: 'large-6002', type: 'assistant', text: 'next' });
  assert.equal(next.seq, 6002);
});

test('session caches are globally bounded and an evicted session resumes after re-hydration', () => {
  const rows = [];
  const db = {
    // Filter by opts.eventType like the real store does — see the comment on the
    // other mocks in this file above.
    listRuntimeEvents(sessionId, opts = {}) {
      const scoped = rows.filter((row) => row.ctmSessionId === sessionId);
      return opts.eventType ? scoped.filter((row) => row.type === opts.eventType) : scoped;
    },
    appendRuntimeEvent(event) {
      const prior = rows.find((row) => row.idempotencyKey === event.idempotencyKey);
      if (prior) return prior;
      const row = { id: rows.length + 1, ...event };
      rows.push(row);
      return row;
    },
  };
  kernel.resetSequenceCache();
  const cap = kernel.getCacheStats().cap;
  for (let index = 0; index < 500; index += 1) {
    kernel.recordCanonicalEvent(db, `bounded-${index}`, {
      id: `message-${index}`, type: 'assistant', text: String(index),
    });
  }
  assert.ok(kernel.getCacheStats().eventSessions <= cap);
  assert.ok(kernel.getCacheStats().sequenceSessions <= cap);
  assert.equal(kernel.hasSessionCache('bounded-0'), false);
  const durable = kernel.replayCanonicalEvents(db, 'bounded-0').events;
  assert.equal(durable.length, 1);
  kernel.hydrateCanonicalEventCache('bounded-0', durable);
  const next = kernel.recordCanonicalEvent(db, 'bounded-0', {
    id: 'message-next', type: 'assistant', text: 'next',
  });
  assert.equal(next.seq, 2);
  assert.equal(kernel.forgetSession('bounded-0'), true);
  assert.equal(kernel.hasSessionCache('bounded-0'), false);
});

test('forgetSession prevents late owner persistence from resurrecting a cache', async () => {
  let resolveWrite;
  const db = {
    appendRuntimeEvent(event) {
      return new Promise((resolve) => { resolveWrite = () => resolve({ id: 1, ...event }); });
    },
  };
  kernel.resetSequenceCache();
  kernel.recordCanonicalEvent(db, 'forgotten-pending', {
    id: 'pending', type: 'assistant', text: 'pending',
  });
  kernel.forgetSession('forgotten-pending');
  resolveWrite();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(kernel.hasSessionCache('forgotten-pending'), false);
  assert.equal(kernel.getCacheStats().eventSessions, 0);
  assert.equal(kernel.getCacheStats().sequenceSessions, 0);
});

test('runtime input lifecycle projects to canonical client message acknowledgements', () => {
  const accepted = kernel.canonicalizeRuntimeEvent({
    eventId: 'e1', type: 'user_input', payload: { inputId: 'web-1', text: 'go' },
  });
  const delivered = kernel.canonicalizeRuntimeEvent({
    eventId: 'e2', type: 'input_status', payload: { inputId: 'web-1', result: 'delivered' },
  });
  assert.equal(accepted.type, 'input.accepted');
  assert.equal(accepted.data.clientMessageId, 'web-1');
  assert.equal(delivered.type, 'input.delivered');
});

test('client message ids are bounded to transport-safe durable identifiers', () => {
  assert.equal(kernel.normalizeClientMessageId(' web-safe_1:attempt.2 '), 'web-safe_1:attempt.2');
  assert.equal(kernel.normalizeClientMessageId('bad id with spaces'), '');
  assert.equal(kernel.normalizeClientMessageId('x'.repeat(161)), '');
  assert.equal(kernel.normalizeClientMessageId({ id: 'object' }), '');
});

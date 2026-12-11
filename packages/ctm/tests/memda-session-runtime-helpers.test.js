'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { loadMemdaSessionDependencies } = require('./helpers/load-memda-session-dependencies');

const {
  createPermissionOutcomeOverlay,
  exactPromptEchoIndex,
  createHistoryTestInjector,
  activityOwnerId,
  latestUserMessageUuid,
  collectHistoryReplacePreservation,
  upsertMessageByIdentity,
  createCopyFeedbackController,
  resolveCanonicalItemIdentity,
  promptTwinIndex,
  turnTerminalOf,
  v2TurnTerminalNotice,
  v2KindRenderer,
  partitionTurnResponses,
  thinkingSummaryLabel,
  turnThinkingHiddenMeta,
  currentDurableInterjectSessionId,
  selectRenderScroll,
} = require('../public/js/memda-session-runtime-helpers');

test('durable interject selector requires the exact active current snapshot, not remembered or stale projection alone', () => {
  const goal = { goalId: 'goal', sessionId: 'tab', activationTurnId: 'turn', status: 'active' };
  const state = { _activeRuntimeTurnId: 'turn', workState: { runtimeTurnId: 'turn', goal } };
  assert.equal(currentDurableInterjectSessionId('tab', state), 'tab');
  for (const mutation of [
    { _activeRuntimeTurnId: 'old' },
    { workState: { runtimeTurnId: '', goal } },
    { workState: { runtimeTurnId: 'turn', goal: [] } },
    { workState: { runtimeTurnId: 'turn', goal: { ...goal, goalId: '' } } },
    { workState: { runtimeTurnId: 'turn', goal: { ...goal, sessionId: 'foreign' } } },
    { workState: { runtimeTurnId: 'turn', goal: { ...goal, activationTurnId: 'old' } } },
    { workState: { runtimeTurnId: 'turn', goal: { ...goal, status: 'completed' } } },
    { workState: { runtimeTurnId: 'turn', goal: null }, goalProjection: goal },
  ]) assert.equal(currentDurableInterjectSessionId('tab', { ...state, ...mutation }), undefined);
});

test('late provider prompt upserts a near-time transport-only twin owned by the same response', () => {
  const rows = [
    { role: 'user', historyRowUuid: 'transport-row', content: 'same prompt', timestamp: '2026-09-02T04:13:02.092Z', historyIndex: 0 },
    { role: 'system', liveActivity: true, metadata: { turnId: 'provider-prompt' } },
    { role: 'assistant', uuid: 'answer-1', metadata: { turnId: 'provider-prompt' } },
  ];
  const incoming = { role: 'user', uuid: 'provider-prompt', content: 'same prompt', timestamp: 1788322381974 };
  const result = upsertMessageByIdentity(rows, incoming, {
    identityOf: (item) => item.uuid || item.historyRowUuid,
    equivalentIndex: promptTwinIndex,
    shouldUseIncoming: () => true,
    reconcile(selected, existing) { selected.historyIndex = existing.historyIndex; },
  });
  assert.equal(result.added, false);
  assert.equal(rows.length, 3);
  assert.equal(rows[0].uuid, 'provider-prompt');
  assert.equal(rows[0].historyIndex, 0);
});

test('provider prompt identity rekeys an exact transport-only twin instead of creating a duplicate', () => {
  const canonical = {
    orderedIds: ['transport-row'],
    itemsById: {
      'transport-row': {
        role: 'user', historyRowUuid: 'transport-row', content: 'same prompt', timestamp: 't',
      },
    },
    itemMetaById: { 'transport-row': { source: 'snapshot' } },
  };
  const incoming = { role: 'user', uuid: 'provider-prompt', content: 'same prompt', timestamp: 't' };
  const resolved = resolveCanonicalItemIdentity(canonical, incoming, (item) => item.uuid || item.historyRowUuid);
  assert.equal(resolved, 'provider-prompt');
  assert.deepEqual(canonical.orderedIds, ['provider-prompt']);
  assert.equal(canonical.itemsById['provider-prompt'].historyRowUuid, 'transport-row');
  assert.equal(canonical.itemsById['transport-row'], undefined);
});

test('provider prompt rekey collapses a transport twin when the provider key already exists', () => {
  const provider = { role: 'user', uuid: 'provider-prompt', content: 'same prompt', timestamp: 1788322381974 };
  const canonical = {
    orderedIds: ['transport-row', 'provider-prompt', 'turn-activity:provider-prompt'],
    itemsById: {
      'transport-row': { role: 'user', historyRowUuid: 'transport-row', content: 'same prompt', timestamp: '2026-09-02T04:13:02.092Z' },
      'provider-prompt': provider,
      'turn-activity:provider-prompt': { role: 'system', liveActivity: true, metadata: { turnId: 'provider-prompt' } },
    },
    itemMetaById: {
      'transport-row': { source: 'snapshot' }, 'provider-prompt': { source: 'live' },
      'turn-activity:provider-prompt': { source: 'live' },
    },
  };
  const resolved = resolveCanonicalItemIdentity(canonical, provider, (item) => item.uuid || item.historyRowUuid);
  assert.equal(resolved, 'provider-prompt');
  assert.deepEqual(canonical.orderedIds, ['provider-prompt', 'turn-activity:provider-prompt']);
  assert.equal(canonical.itemsById['provider-prompt'], provider);
  assert.equal(canonical.itemsById['transport-row'], undefined);
});

test('activity ownership accepts server turnId and open-turn fallback identities', () => {
  assert.equal(activityOwnerId({ liveActivity: true, metadata: { turnId: 'prompt-1' } }), 'prompt-1');
  assert.equal(latestUserMessageUuid({ messages: [], _openTurnPromptUuid: 'prompt-2' }), 'prompt-2');
});

test('generation preservation retains an equal-timestamp completed sidecar for an incoming owner', () => {
  const activity = {
    liveActivity: true, timestamp: 2,
    metadata: { completed: true, turnId: 'prompt-1' },
  };
  const history = {
    canonical: {
      orderedIds: ['prompt-1', 'turn-activity:prompt-1'],
      itemsById: { 'prompt-1': { uuid: 'prompt-1', timestamp: 1 }, 'turn-activity:prompt-1': activity },
    },
  };
  const kept = collectHistoryReplacePreservation(history, [
    { uuid: 'prompt-1', timestamp: 1 }, { uuid: 'answer-1', timestamp: 2 },
  ], {
    identityOf: (item) => activityOwnerId(item) ? `turn-activity:${activityOwnerId(item)}` : item.uuid,
    isCompleted: (item) => item.metadata?.completed === true,
  });
  assert.deepEqual(kept, [activity]);
});

test('identity upsert replaces a durable twin in place and invokes order reconciliation', () => {
  const rows = [{ uuid: 'answer-1', content: 'durable', historyIndex: 2 }];
  const live = { uuid: 'answer-1', content: 'live' };
  let reconciled = false;
  const result = upsertMessageByIdentity(rows, live, {
    identityOf: (item) => item.uuid,
    shouldUseIncoming: () => true,
    reconcile(selected, existing) {
      reconciled = true;
      selected.historyIndex = existing.historyIndex;
    },
  });
  assert.equal(result.added, false);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].content, 'live');
  assert.equal(rows[0].historyIndex, 2);
  assert.equal(reconciled, true);
});

test('copy feedback restores onto a rerendered button until the original expiry', () => {
  const ws = {};
  let now = 1000;
  const controller = createCopyFeedbackController({
    now: () => now,
    hash: (text) => `hash-${text}`,
    getState: () => ws,
    setTimeout: () => 1,
    clearTimeout() {},
  });
  const feedbackKey = controller.key('code');
  const first = {};
  controller.set(first, 'Copied', { sessionId: 'session-1', key: feedbackKey });
  const rerendered = {};
  now = 1100;
  controller.restore(rerendered, 'session-1', feedbackKey);
  assert.equal(rerendered.textContent, 'Copied');
  assert.equal(rerendered.disabled, true);
  assert.equal(ws._copyFeedback.expiresAt, 6000);
});

test('permission outcome projection is bounded, deduplicated, and forgettable', () => {
  const overlay = createPermissionOutcomeOverlay({ now: () => 123 });
  const ws = { messages: [] };
  overlay.remember(ws, {
    source: { command: 'x'.repeat(5000), args: ['y'.repeat(600)], approvalOptions: ['allow'] },
  }, 'perm-1', 'resolved', 'ok', { decision: 'allow', label: 'done' });
  overlay.remember(ws, { source: { command: 'new' } }, 'perm-1', 'denied', 'no', { decision: 'deny' });

  assert.equal(ws._terminalPermissionOutcomes.length, 1);
  assert.equal(ws._terminalPermissionOutcomes[0].status, 'denied');
  assert.equal(ws._terminalPermissionOutcomes[0].source.command, 'new');
  assert.equal(ws._terminalPermissionOutcomes[0].observedAt, 123);
  overlay.forget(ws, 'perm-1');
  assert.deepEqual(ws._terminalPermissionOutcomes, []);
});

test('exact prompt echo matching distinguishes anonymous and identified rows', () => {
  const merged = [
    { message: { role: 'user', content: 'same', timestamp: 't' } },
    { message: { role: 'user', content: 'same', timestamp: 't', uuid: 'u-1' } },
  ];
  const identity = (message) => String(message.uuid || '');
  const prompt = { role: 'user', content: 'same', timestamp: 't' };
  assert.equal(exactPromptEchoIndex(merged, identity, prompt, true), 0);
  assert.equal(exactPromptEchoIndex(merged, identity, prompt, false), 1);
});

test('history test injector registers ownership and synthesizes stable prompt lineage', () => {
  let handled = null;
  const injector = createHistoryTestInjector({
    getState: () => ({}),
    registerHistoryTransportOperation: () => ({
      requestId: 'req-1', contractVersion: 2, cycleId: 'cycle-1', mode: 'replace',
      cursor: '', requestedGeneration: 4, requestedOrderingGeneration: 5,
    }),
    handleHistory: (message) => { handled = message; },
  });

  injector({ id: 'session-1', messages: [
    { role: 'user', content: 'prompt' },
    { role: 'assistant', content: 'answer' },
  ] });

  assert.equal(handled.historyRequestId, 'req-1');
  assert.equal(handled.messages[0].uuid, 'test-history:req-1:0');
  assert.equal(handled.messages[1].parentUuid, 'test-history:req-1:0');
});

// ---------- v2 text-lane terminal contract ------------------------------------------
// The server read boundary (lib/memda-v2-row-presentation.js) now serves metadata.terminal
// directly on every v2-lane row — v2TurnTerminalNotice is a straight passthrough, the client-side
// `[Memda <status>] <message>` regex parse is retired.

test('v2TurnTerminalNotice returns metadata.terminal for a v2-lane row (the server provides the shape directly)', () => {
  assert.deepEqual(
    v2TurnTerminalNotice({ kind: 'assistant_progress_summary', metadata: { terminal: { status: 'failed', message: 'boom' } } }),
    { status: 'failed', message: 'boom' },
  );
});

test('v2TurnTerminalNotice returns null when metadata.terminal is absent', () => {
  assert.equal(v2TurnTerminalNotice({ kind: 'assistant_progress_summary', text: '[Memda failed] boom' }), null);
  assert.equal(v2TurnTerminalNotice({ kind: 'assistant_final', metadata: {} }), null);
  assert.equal(v2TurnTerminalNotice(null), null);
});

test('turnTerminalOf resolves a v2-lane terminal-notice row via metadata.turnId + metadata.terminal', () => {
  const turn = {
    prompt: { message: { uuid: 'turn-v2-1' } },
    responses: [
      { message: { role: 'assistant', kind: 'assistant_progress_summary', metadata: { turnId: 'turn-v2-1', terminal: { status: 'failed', message: 'boom' } } } },
    ],
  };
  assert.deepEqual(turnTerminalOf(turn, []), { status: 'failed', message: 'boom' });
});

// ---------- kind-driven dispatch + turn thinking disclosure (pure logic) ----------

test('v2KindRenderer maps each of the 8 v2 kinds to its renderer slot; unknown/absent kind is empty', () => {
  assert.equal(v2KindRenderer({ kind: 'user_prompt' }), 'prompt');
  assert.equal(v2KindRenderer({ kind: 'context_note' }), 'prompt');
  assert.equal(v2KindRenderer({ kind: 'assistant_final' }), 'answer');
  assert.equal(v2KindRenderer({ kind: 'assistant_progress' }), 'narration');
  assert.equal(v2KindRenderer({ kind: 'assistant_context_summary' }), 'narration');
  assert.equal(v2KindRenderer({ kind: 'assistant_reasoning' }), 'turn-reasoning');
  assert.equal(v2KindRenderer({ kind: 'reasoning_hidden' }), 'turn-reasoning');
  assert.equal(v2KindRenderer({ kind: 'assistant_progress_summary' }), 'turn-terminal');
  assert.equal(v2KindRenderer({ kind: 'something_else' }), '');
  assert.equal(v2KindRenderer({}), '');
  assert.equal(v2KindRenderer(null), '');
});

test('partitionTurnResponses splits reasoning/terminal/final out of a turn\'s responses, first-terminal-wins, last-answer-wins', () => {
  const responses = [
    { message: { kind: 'assistant_reasoning', text: 'first thought', timestamp: 1 }, messageIndex: 0 },
    { message: { kind: 'assistant_progress_summary', metadata: { terminal: { status: 'failed', message: 'boom' } } }, messageIndex: 1 },
    { message: { kind: 'assistant_progress_summary', metadata: { terminal: { status: 'blocked', message: 'ignored, first wins' } } }, messageIndex: 2 },
    { message: { kind: 'assistant_final', content: 'first answer' }, messageIndex: 3 },
    { message: { kind: 'assistant_final', content: 'last answer wins' }, messageIndex: 4 },
  ];
  const part = partitionTurnResponses(responses);
  assert.equal(part.reasoning.length, 1);
  assert.equal(part.reasoning[0].text, 'first thought');
  assert.equal(part.reasoning[0].redacted, false);
  assert.deepEqual(part.terminal, { status: 'failed', message: 'boom' });
  assert.equal(part.final.message.content, 'last answer wins');
  assert.equal(part.rest.length, 2, 'rest holds both answer rows, never the reasoning/terminal rows');
});

test('partitionTurnResponses marks a reasoning row redacted when its text is empty or metadata.reasoning.redacted is set', () => {
  const part = partitionTurnResponses([
    { message: { kind: 'assistant_reasoning', text: '' } },
    { message: { kind: 'assistant_reasoning', text: 'visible', metadata: { reasoning: { redacted: true } } } },
    { message: { kind: 'assistant_reasoning', text: 'readable' } },
  ]);
  assert.deepEqual(part.reasoning.map((r) => r.redacted), [true, true, false]);
});

test('thinkingSummaryLabel derives "Thinking" when timestamps are missing/unparseable or under a second', () => {
  assert.equal(thinkingSummaryLabel({}), 'Thinking');
  assert.equal(thinkingSummaryLabel({ firstTs: 'not-a-date', finalTs: 'also-not', sections: 1 }), 'Thinking');
  assert.equal(thinkingSummaryLabel({ firstTs: 1000, finalTs: 1400, sections: 1 }), 'Thinking');
});

test('thinkingSummaryLabel formats seconds under a minute and minutes+seconds at/over a minute, appending the section count at 2+', () => {
  assert.equal(thinkingSummaryLabel({ firstTs: 0, finalTs: 5000, sections: 1 }), 'Thought for 5s');
  assert.equal(thinkingSummaryLabel({ firstTs: 0, finalTs: 5000, sections: 3 }), 'Thought for 5s · 3 sections');
  assert.equal(thinkingSummaryLabel({ firstTs: '2026-09-23T13:22:15.956Z', finalTs: '2026-09-23T13:23:15.653Z', sections: 5 }), 'Thought for 1m 00s · 5 sections');
});

test('turnThinkingHiddenMeta is true only when there is reasoning AND every row is redacted', () => {
  assert.equal(turnThinkingHiddenMeta({ reasoning: [] }), false);
  assert.equal(turnThinkingHiddenMeta({ reasoning: [{ redacted: true }, { redacted: false }] }), false);
  assert.equal(turnThinkingHiddenMeta({ reasoning: [{ redacted: true }, { redacted: true }] }), true);
});

test('render scroll intent survives a pending replacement and refreshes after completion in Node and browser exports', () => {
  const fs = require('node:fs');
  const vm = require('node:vm');
  const browser = { window: {} };
  vm.runInNewContext(fs.readFileSync(require.resolve('../public/js/memda-session-runtime-helpers'), 'utf8'), browser);
  const retained = Object.freeze({ near: false, top: 3424, anchor: { type: 'identity', identity: 'reader' } });
  const transient = Object.freeze({ near: false, top: 0, anchor: { type: 'identity', identity: 'partial' } });
  const fresh = Object.freeze({ near: false, top: 440, anchor: { type: 'identity', identity: 'new-reader' } });
  const generation = Object.freeze({ near: false, top: 220, anchor: { type: 'identity', identity: 'generation' } });
  const cases = [
    [Object.freeze({ renderingMessages: true, _renderScroll: retained }), transient, retained],
    [Object.freeze({ renderingMessages: false, _renderScroll: retained }), fresh, fresh],
    [Object.freeze({ renderingMessages: true }), fresh, fresh],
    [Object.freeze({ renderingMessages: false }), fresh, fresh],
    [Object.freeze({ renderingMessages: true, _renderScroll: retained, _historyGenerationScrollRender: generation }), transient, generation],
    [Object.freeze({ renderingMessages: false, _renderScroll: retained, _historyGenerationScrollRender: generation }), fresh, generation],
    [null, fresh, fresh],
  ];
  for (const [name, select] of [['Node', selectRenderScroll], ['browser', browser.window.MemdaSessionRuntimeHelpers.selectRenderScroll]]) {
    for (const [state, observed, expected] of cases) assert.equal(select(state, observed), expected, name);
  }
});


// A socket reconnect makes the tab re-request its history WHILE a turn is still running.
// When that mid-turn page already carries the durable row for the turn the client holds open, the
// session must still draw exactly ONE `.memda-turn-prompt`.
//
// The served row is stamped with the store's OPAQUE turn id (lib/submission-ack.js
// `memdaStoredTurnIdForPrompt` -> conversation-provider-adapters `_opaqueTurnId`) and its
// `order_key` (`0:<ts>:source:<memberOrder>:<seq>:<hash16>`, conversation-provider-adapters
// `_positionKey`) never carries the client-minted `umsg-<uuid>` id — so the client cannot recover
// its own id from the row. The uuid-keyed dedupe inside `mergeCapturedOpenTurn` therefore missed
// and re-grafted the optimistic prompt row beside the page's durable row: two `.memda-turn-prompt`
// rows, collapsing only once the submit `sent` frame arrives and
// `pairOptimisticPromptsWithStored` renames the stored row and drops the optimistic one. When that
// ack was delayed past the assertion the duplicate persisted for the whole wait.
//
// The page/row shapes below mirror the real payload observed in the failing render trace: the
// durable row's `timestamp` is the server's ISO instant, the optimistic row's is the client's
// epoch-ms send instant ~272 ms earlier, and both carry the same submitted text. Ids are synthetic
// placeholders only — no real session, row or turn id appears here.
//
// The SECOND path to the same duplicate, covered by the last three cases: `renderSession`
// re-hydrates pending outbox entries (`hydratePromptOutboxEntries`, insertOrdered) AFTER
// `activateSession` already ran `reconcileOutboxAgainstHistory`, so when the page carried the durable
// row the uuid-keyed upsert appended the client-identity ghost (`umsg-…`) beside the store's
// opaque-id row and nothing retired it until the `sent` ack arrived. Both fixes stay on durable
// evidence (a row's `historyRowUuid` / `orderKey`, never text alone), and the render-side retire is
// kept OUT of the set handed to `outbox.reconcile` — no durability claim is made on circumstantial
// evidence.
//
// Harness runs the real client modules in a vm (same pattern as
// tests/memda-user-message-upsert.test.js and tests/memda-activity-render-dedup.test.js via
// tests/helpers/load-memda-session-dependencies.js). `window`, `globalThis` and `self` are the SAME
// object, as in a browser, so the client's ONE origin predicate (public/js/core/message-origin.js,
// asked by name, never by role literal) resolves as it does on the page.

const ORIGIN_SCRIPT = path.join(__dirname, '../public/js/core/message-origin.js');
const SESSION_SCRIPT = path.join(__dirname, '../public/js/memda-session.js');

function loadClient() {
  const state = { sessions: new Map(), activeTab: null };
  const sent = [];
  const sandbox = {
    state,
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    document: { visibilityState: 'visible', addEventListener() {}, getElementById() { return null; } },
    navigator: { clipboard: {}, platform: 'MacIntel' },
    setTimeout: () => 0,
    clearTimeout() {},
    setInterval: () => 0,
    clearInterval() {},
    requestAnimationFrame: () => 0,
    cancelAnimationFrame() {},
    fetch: () => Promise.resolve({ ok: true, json: () => Promise.resolve({}) }),
    send: (message) => { sent.push(message); return true; },
    escHtml: (value) => value,
    DOMPurify: { sanitize: (value) => value },
    console,
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  sandbox.self = sandbox;
  sandbox.CTM_MEMDA_HISTORY_HTTP_FALLBACK = false;
  // The ONE origin predicate must resolve before the runtime helpers ask it by name.
  vm.runInNewContext(fs.readFileSync(ORIGIN_SCRIPT, 'utf8'), sandbox, { filename: ORIGIN_SCRIPT });
  loadMemdaSessionDependencies(sandbox);
  vm.runInNewContext(fs.readFileSync(SESSION_SCRIPT, 'utf8'), sandbox, { filename: SESSION_SCRIPT });
  return { api: sandbox.window.MemdaSession, state, window: sandbox.window, sent };
}

const SESSION_ID = 'sess-reconnect-rerequest-1';
const CLIENT_ID = 'umsg-f07bb12b-c28a-4227-9f16-b1a6ea409e64'; // client-minted, lives only client-side
const TURN_ID = '0f7f4a399d4743270ff9c13623ab18276860cdc4c1f452906f88a3e16e15751b'; // opaque store id
// Synthetic store stable key. A literal 64-hex value here trips the destination privacy scan's
// `generic-api-key` entropy rule (a finding the policy cannot waive in a policy-less export tree),
// so the fixture spells the same shape explicitly instead: low-entropy, never key material.
const STABLE_KEY = 'a'.repeat(64);
const ORDER_KEY = '0:2026-12-05T18:09:58.488Z:source:00000000:00000000000000000000:136f336aad8df767';
const SERVER_TS = '2026-12-05T18:09:58.488Z';
const CLIENT_MS = 1796494198216; // 2026-12-05T18:09:58.216Z — 272 ms before the server's row
const PROMPT = 'Run tools and keep the open context';

function mount(api, state, id = SESSION_ID) {
  state.sessions.set(id, { id, meta: { type: 'memda' } });
  const ws = api.getState(id);
  ws.historyLifecycle = api._createHistoryLifecycleForTest(id);
  ws.isGenerating = true;
  ws._currentAssistant = { toolCalls: [{ id: 'shell-1', tool: 'run_shell' }] };
  return ws;
}

// The client's own optimistic row for the open turn, plus the open-turn identity that gates the
// graft. `ghost: true` is the outbox bubble shape (`hydratePromptOutboxEntries`); the plain shape
// is the live optimistic append.
function seedOpenTurn(api, ws, options = {}) {
  const row = {
    role: 'user',
    content: PROMPT,
    timestamp: CLIENT_MS,
    uuid: CLIENT_ID,
  };
  if (options.ghost === true) row.clientOutboxGhost = true;
  ws.messages.push(row);
  ws.messageCount = ws.messages.length;
  ws._openTurnPromptUuid = CLIENT_ID;
  return row;
}

// The server's durable row for that same submission: opaque turn id, v2 stable key + order key.
function durableRow(overrides = {}) {
  return Object.assign({
    role: 'user', content: PROMPT, timestamp: SERVER_TS,
    uuid: TURN_ID, historyRowUuid: STABLE_KEY, orderKey: ORDER_KEY,
    historyIndex: 0, messageIndex: 0, kind: 'user_prompt',
  }, overrides);
}

function page(messages, extra = {}) {
  return Object.assign({
    type: 'memda-history', id: SESSION_ID, mode: 'replace', historyMode: 'replace',
    total: messages.length, hasMore: false, hasMoreNewer: false, offset: 0,
    promptEntries: [], promptCount: 0,
    source: 'memda-session-rows', settled: true, readiness: { reason: 'complete' },
    projection: { valid: true, status: 'healthy', epoch: 0, orderingEpoch: 2 },
    coverage: { generation: 0, authoritative: true, complete: true, level: 'complete' },
  }, extra, { messages });
}

// The outbox's own client-side row for that same submission: the client message id it minted, the
// text it sent, and the send instant. `prompt-outbox.js` owns this shape.
function outboxEntry(overrides = {}) {
  return Object.assign({
    clientMessageId: CLIENT_ID, text: PROMPT, createdAt: CLIENT_MS,
    attachments: [], state: 'inflight', durableTurnId: null,
  }, overrides);
}

// The ghost bubble `hydratePromptOutboxEntries` draws for a pending entry.
function ghostRow() {
  return { role: 'user', content: PROMPT, timestamp: CLIENT_MS, uuid: CLIENT_ID, clientOutboxGhost: true };
}

// A stand-in for public/js/prompt-outbox.js that records what the reconcile claimed (the durable set
// it was handed) and never acks anything by itself — so a row can only disappear on the session's own
// durable evidence, not because the fake retired it.
function fakeOutbox(entries) {
  const calls = [];
  const api = {
    append: () => ({ clientMessageId: CLIENT_ID }),
    list: () => entries,
    reconcile(id, durableUuids) {
      calls.push({ id, uuids: Array.from(durableUuids || []) });
      return { acked: [], archived: [] };
    },
    touchAckDeadline() {},
    expireAckDeadlines() {},
  };
  return { api, calls };
}

function userRows(ws) {
  return (ws.messages || []).filter((m) => m && m.role === 'user');
}

function promptTurns(api, ws) {
  return api._groupMemdaMessagesIntoTurnsForTest(ws.messages).filter((turn) => turn && turn.prompt);
}

test('a mid-turn re-request whose page already carries the open turn draws ONE prompt row', () => {
  const { api, state } = loadClient();
  const ws = mount(api, state);
  seedOpenTurn(api, ws, { ghost: true });

  api._injectHistoryForTest(page([durableRow()]));

  assert.equal(userRows(ws).length, 1, 'the durable row and the optimistic row are one submission');
  assert.equal(promptTurns(api, ws).length, 1, 'exactly one .memda-turn-prompt is drawn');
});

test('the same holds for a plain (non-ghost) optimistic open-turn row', () => {
  const { api, state } = loadClient();
  const ws = mount(api, state);
  seedOpenTurn(api, ws, {});

  api._injectHistoryForTest(page([durableRow()]));

  assert.equal(userRows(ws).length, 1);
  assert.equal(promptTurns(api, ws).length, 1);
});

// The exact sequence the browser trace shows when the two rows persist (flake class A): by the
// time the reconnect page is merged, the client's own row has ALREADY been stamped with the store's
// transport identity -- `historyRowUuid` + `historyIndex` from an earlier page/echo merge, with no
// `orderKey` of its own -- while the submission's store row arrives under the OPAQUE turn id, so it
// shares no uuid with it. The client row is still the client's row (the id it minted, `umsg-…`), so a
// store-marker disqualifier made the merge re-graft it beside the store row: 2 rows until the `sent`
// ack arrived, for the whole wait when the ack never comes.
test('a client row already stamped with the store transport identity is not re-grafted beside its store row', () => {
  const { api, state } = loadClient();
  const ws = mount(api, state);
  const open = seedOpenTurn(api, ws, {});
  open.historyRowUuid = STABLE_KEY;
  open.historyIndex = 0;

  api._injectHistoryForTest(page([durableRow()]));

  assert.equal(userRows(ws).length, 1, 'the stamped client row and the store row are one submission');
  assert.equal(promptTurns(api, ws).length, 1, 'exactly one .memda-turn-prompt is drawn');
});

// The other half of the same rule, on the store-identity side: a store row re-encountered as the
// captured open turn under a DIFFERENT uuid but the SAME transport row is that store row, not a
// second one. Nine distinct same-text durable sends still each keep their own row (above).
test('a store row re-encountered as the captured open turn is not grafted beside itself', () => {
  const { api, state } = loadClient();
  const ws = mount(api, state);
  const open = durableRow({ uuid: 'a'.repeat(64) });
  ws.messages.push(open);
  ws.messageCount = ws.messages.length;
  ws._openTurnPromptUuid = open.uuid;

  api._injectHistoryForTest(page([durableRow()]));

  assert.equal(userRows(ws).length, 1, 'same historyRowUuid means the same store row');
  assert.equal(promptTurns(api, ws).length, 1);
});

test('an open turn the page does NOT carry is still grafted (the mid-turn reattach still works)', () => {
  const { api, state } = loadClient();
  const ws = mount(api, state);
  seedOpenTurn(api, ws, {});

  // The page's newest durable prompt is a DIFFERENT submission.
  api._injectHistoryForTest(page([durableRow({ content: 'Verify the shell script', uuid: 'a'.repeat(64), historyRowUuid: 'b'.repeat(64) })]));

  assert.equal(userRows(ws).length, 2, 'the page row plus the reattached open row');
  assert.equal(promptTurns(api, ws).length, 2);
});

test('two distinct same-text sends both survive (never dedupe on text alone)', () => {
  const { api, state } = loadClient();
  const ws = mount(api, state);
  seedOpenTurn(api, ws, {});

  // An EARLIER, already-durable send of the SAME text, well outside the send-latency slack.
  const earlierMs = CLIENT_MS - 30000;
  api._injectHistoryForTest(page([
    durableRow({ uuid: 'c'.repeat(64), historyRowUuid: 'd'.repeat(64), timestamp: new Date(earlierMs).toISOString() }),
  ]));

  assert.equal(userRows(ws).length, 2, 'the earlier send and the open send are two rows');
  assert.equal(promptTurns(api, ws).length, 2);
});

// A client-minted row (`umsg-…`) is never STORE EVIDENCE, only ever the row that gets
// COVERED. Left in the coverage list, a settled send's own row claimed ITSELF by id, its store row
// stayed unclaimed, and the text fallback then handed that store row to a LATER same-text send
// inside the slack -- hiding a legitimately pending bubble until its own store row arrived.
test('a minted row is never store evidence: a later same-text send keeps its pending bubble', () => {
  const { api, state } = loadClient();
  const ws = mount(api, state);
  // Send A, settled: the client's own row, stamped durable by the store under the id it minted, with
  // the store's opaque row for the same submission beside it.
  const mintedA = seedOpenTurn(api, ws, {});
  mintedA.historyRowUuid = CLIENT_ID;
  mintedA.historyIndex = 0;
  mintedA.kind = 'user_prompt';
  ws.messages.push(durableRow());
  ws.messageCount = ws.messages.length;
  ws._openTurnPromptUuid = null;

  // Send B: the SAME text 900 ms later, still pending -- its own store row has not arrived.
  const entryB = outboxEntry({ clientMessageId: 'umsg-0b5f2c7e-9a41-4d0b-8f22-6d1e7a3c4b58', createdAt: CLIENT_MS + 900 });
  api._hydratePromptOutboxEntriesForTest(SESSION_ID, [outboxEntry(), entryB]);

  assert.equal(userRows(ws).length, 3, 'A (minted) + A (store) + B pending — B is not swallowed by A\'s store row');
  assert.ok(userRows(ws).some((row) => row.uuid === entryB.clientMessageId), 'B keeps its own pending row');
  assert.equal(promptTurns(api, ws).length, 3);
});

test('a page whose newest durable prompt is a different one does not swallow the open row', () => {
  const { api, state } = loadClient();
  const ws = mount(api, state);
  seedOpenTurn(api, ws, {});

  api._injectHistoryForTest(page([
    durableRow({ content: 'Run tools and keep the OTHER context', uuid: 'e'.repeat(64), historyRowUuid: 'f'.repeat(64), timestamp: SERVER_TS }),
  ]));

  assert.equal(userRows(ws).length, 2);
  assert.equal(promptTurns(api, ws).length, 2);
});

test('a durable row is never merged into another durable row', () => {
  const { api, state } = loadClient();
  const ws = mount(api, state);
  // No open turn at all: two distinct durable same-text rows must both stay.
  api._injectHistoryForTest(page([
    durableRow({ uuid: '1'.repeat(64), historyRowUuid: '2'.repeat(64) }),
    durableRow({ uuid: '3'.repeat(64), historyRowUuid: '4'.repeat(64) }),
  ]));
  assert.equal(userRows(ws).length, 2);
  assert.equal(promptTurns(api, ws).length, 2);
});

// --- The second path to the same duplicate: the outbox re-hydrate runs AFTER the reconcile ---------
//
// `renderSession` re-hydrates pending outbox entries (`hydratePromptOutboxEntries`, insertOrdered)
// after `activateSession` already ran `reconcileOutboxAgainstHistory`. When the page carried the
// durable row, the uuid-keyed upsert appended the client-identity ghost (`umsg-…`) BESIDE the store's
// opaque-id row, and nothing retired it until the `sent` ack landed — the two rows the trace shows.

test('a pending outbox entry whose submission the store already holds is not hydrated as a ghost', () => {
  const { api, state } = loadClient();
  const ws = mount(api, state);
  ws.messages.push(durableRow());
  ws.messageCount = ws.messages.length;

  api._hydratePromptOutboxEntriesForTest(SESSION_ID, [outboxEntry()]);

  assert.equal(userRows(ws).length, 1, 'the store row IS this submission — no ghost beside it');
  assert.equal(promptTurns(api, ws).length, 1);
});

test('the same hydrate still draws the ghost for a submission the store does not hold', () => {
  const { api, state } = loadClient();
  const ws = mount(api, state);
  ws.messages.push(durableRow({ content: 'Verify the shell script', uuid: '9'.repeat(64), historyRowUuid: '8'.repeat(64) }));
  ws.messageCount = ws.messages.length;

  api._hydratePromptOutboxEntriesForTest(SESSION_ID, [outboxEntry()]);

  assert.equal(userRows(ws).length, 2, 'an unproven send must still show its pending bubble');
  assert.equal(promptTurns(api, ws).length, 2);
});

test('a confirmed delivery retires the ghost drawn beside the store row, without claiming durability', () => {
  const { api, state, window: sandboxWindow } = loadClient();
  const ws = mount(api, state);
  ws.messages.push(durableRow(), ghostRow());
  ws.messageCount = ws.messages.length;
  const outbox = fakeOutbox([outboxEntry()]);
  sandboxWindow.CTMPromptOutbox = outbox.api;

  api.reconcilePromptOutbox(SESSION_ID);

  assert.equal(userRows(ws).length, 1, 'the ghost settles into the store row it was drawn beside');
  assert.equal(promptTurns(api, ws).length, 1);
  assert.equal(outbox.calls.length, 1, 'the reconcile ran');
  assert.ok(!outbox.calls[0].uuids.includes(CLIENT_ID),
    'the client-minted id is never handed over as durable evidence');
  assert.deepEqual(outbox.calls[0].uuids, [TURN_ID], 'only the store-issued id is durable proof');
});

// --- Preservation cases called out explicitly ---------------------------------------------

test('a pending row NEWER than the newest durable row beyond slack is not covered (a later send)', () => {
  const { api, state } = loadClient();
  const ws = mount(api, state);
  seedOpenTurn(api, ws, {});
  // The store's newest durable same-text row is 5 s OLDER than the client's send — a different,
  // earlier submission, not the one the client holds open.
  const olderMs = CLIENT_MS - 5000;
  api._injectHistoryForTest(page([
    durableRow({ uuid: '7'.repeat(64), historyRowUuid: '6'.repeat(64), timestamp: new Date(olderMs).toISOString() }),
  ]));

  assert.equal(userRows(ws).length, 2, 'the durable earlier send and the open send are two rows');
  assert.equal(promptTurns(api, ws).length, 2);
});

test('a pending outbox entry whose store row predates it beyond slack still draws its ghost', () => {
  const { api, state } = loadClient();
  const ws = mount(api, state);
  // A durable same-text row for an EARLIER send, beyond the 2 s slack.
  ws.messages.push(durableRow({
    uuid: '5'.repeat(64), historyRowUuid: '4'.repeat(64),
    timestamp: new Date(CLIENT_MS - 5000).toISOString(),
  }));
  ws.messageCount = ws.messages.length;

  api._hydratePromptOutboxEntriesForTest(SESSION_ID, [outboxEntry()]);

  assert.equal(userRows(ws).length, 2, 'an entry whose store row is a different send still shows its bubble');
  assert.equal(promptTurns(api, ws).length, 2);
});

test('a pending outbox entry is covered at exactly the slack boundary', () => {
  const { api, state } = loadClient();
  const ws = mount(api, state);
  // The durable row is exactly 2000 ms OLDER than the client send: still the same submission.
  ws.messages.push(durableRow({ timestamp: new Date(CLIENT_MS - 2000).toISOString() }));
  ws.messageCount = ws.messages.length;

  api._hydratePromptOutboxEntriesForTest(SESSION_ID, [outboxEntry()]);

  assert.equal(userRows(ws).length, 1, 'at the slack boundary the store row IS this submission');
  assert.equal(promptTurns(api, ws).length, 1);
});

test('a durable row that is itself a client ghost is never evidence (guards stay on durable rows)', () => {
  const { api, state } = loadClient();
  const ws = mount(api, state);
  // A prior client ghost with a DIFFERENT uuid and NO historyRowUuid: it is not store evidence, so
  // it can neither cover the new entry nor be mistaken for the durable row.
  ws.messages.push({ role: 'user', content: PROMPT, timestamp: CLIENT_MS, uuid: 'ghost-other', clientOutboxGhost: true });
  ws.messageCount = ws.messages.length;

  api._hydratePromptOutboxEntriesForTest(SESSION_ID, [outboxEntry()]);

  assert.equal(userRows(ws).length, 2, 'a client ghost is not proof the store holds this submission');
  assert.equal(promptTurns(api, ws).length, 2);
});

test('a v2/v3 store row (finite historyIndex, no historyRowUuid/orderKey) still covers the open row', () => {
  const { api, state } = loadClient();
  const ws = mount(api, state);
  seedOpenTurn(api, ws, {});

  // The conversation-store lane serves stableKey/positionKey/recordKey rows: durable by historyIndex.
  const v2 = durableRow({ stableKey: STABLE_KEY, positionKey: ORDER_KEY, durableV2: true });
  delete v2.historyRowUuid;
  delete v2.orderKey;
  api._injectHistoryForTest(page([v2]));
  api._hydratePromptOutboxEntriesForTest(SESSION_ID, [outboxEntry()]);

  assert.equal(userRows(ws).length, 1, 'a v2-lane durable row is store evidence too');
  assert.equal(promptTurns(api, ws).length, 1);
});

// Class B: a mid-turn rebuild drops the `.memda-live-activity` card. `renderSession`
// rebuilds the session container and re-draws a live panel only for a message that itself carries
// `liveActivity` — a row `handleHistory` filters out while a live turn is captured — so a session
// still generating can be left with no card until some later live frame happens to arrive. DOM
// removal stack traces put the removal in `renderSession`, called both by
// index.html's `_ensureMemdaSessionClientShape` and by `handleHistory` itself, on the pristine tree
// and on this one. The session's own live assistant (`ws._currentAssistant`) is the one source of
// truth for that panel, so `renderSession` re-draws from it. The predicate asks for REAL activity:
// re-drawing from an assistant with neither tool calls nor segments renders nothing and would take
// away a panel a `liveActivity` message had legitimately drawn.
test('a generating session with live assistant activity asks for its live card to be re-drawn', () => {
  const { window } = loadClient();
  const helpers = window.MemdaSessionRuntimeHelpers;
  const live = (extra) => Object.assign({ isGenerating: true, _currentAssistant: { toolCalls: [], segments: [] } }, extra);

  assert.equal(helpers.liveActivityRedrawAfterRender(live({ _currentAssistant: { toolCalls: [{ id: 'shell-1', tool: 'run_shell' }] } })), true, 'tool calls are activity');
  assert.equal(helpers.liveActivityRedrawAfterRender(live({ _currentAssistant: { segments: [{ kind: 'text' }] } })), true, 'segments are activity');
  assert.equal(helpers.liveActivityRedrawAfterRender(live({})), false, 'nothing to draw must not erase a card');
  assert.equal(helpers.liveActivityRedrawAfterRender(live({ _currentAssistant: null })), false, 'no live assistant, no re-draw');
  assert.equal(helpers.liveActivityRedrawAfterRender(live({ isGenerating: false, _currentAssistant: { toolCalls: [{ id: 'shell-1', tool: 'run_shell' }] } })), false, 'a finished turn draws from its message row');
  assert.equal(helpers.liveActivityRedrawAfterRender(null), false, 'no session, no re-draw');
});

// A later probe (kept artifacts): the residual duplicate was NOT the graft. In the
// failing browser run `mergeCapturedOpenTurn`'s cover check returned TRUE on every history
// application (4 probes; `pending.uuid === pending.historyRowUuid === umsg-…`, `rows` = the store
// row), so nothing was re-grafted — yet `renderSession` appended a `.memda-turn-prompt` at index 0
// AND at index 1 in ONE pass (`renderMemdaTurn` via `renderOne`) and held 2 rows for 24 s. The two
// rows came from the CANONICAL store holding two items for one submission: the early (pre-ack) page
// served the prompt under the client's own minted id (`uuid` AND `historyRowUuid` are the `umsg-…`
// id, no `orderKey`), and the live/optimistic row was merged as its own item beside the store row.
//
// Field evidence from that run's frames: conn1 page 1 = {uuid: umsg-…, historyRowUuid: umsg-…,
// orderKey: null, historyIndex: 0, ts: <T>}; conn1 page 2 = {uuid: <id>, historyRowUuid: <rowId>,
// orderKey: 0:<T>:source:…} — the SAME prompt text and the SAME prompt instant, under two provider
// identities.
//
// `promptTwinMatch` accepted only a pair where exactly ONE side carried a provider id (the
// transport-only twin), and `resolveCanonicalItemIdentity` `continue`d whenever both sides had one —
// so this pair was never unified and both items stayed. The rule below keeps the store's durable
// identity as the survivor and retires the client's minted id onto it. Text alone is never enough: the
// shapes below also require exactly one minted side and agreeing prompt times, and two minted rows are
// two submissions.
test('a client-minted history row and its store row are ONE canonical item (the store identity survives)', () => {
  const { window } = loadClient();
  const helpers = window.MemdaSessionRuntimeHelpers;
  const identityOf = (row) => String(row.uuid || row.messageUuid || row.message_uuid || row.id || row.historyRowUuid || '');
  const store = (items) => ({ orderedIds: Object.keys(items), itemsById: items, itemMetaById: {} });
  // The pre-ack page's own row: the client's minted id in BOTH identity fields, no store key at all.
  const mintedRow = (overrides = {}) => Object.assign({
    role: 'user', content: PROMPT, timestamp: SERVER_TS,
    uuid: CLIENT_ID, historyRowUuid: CLIENT_ID, historyIndex: 0, kind: 'user_prompt',
  }, overrides);

  const first = store({ [TURN_ID]: durableRow() });
  assert.equal(
    helpers.resolveCanonicalItemIdentity(first, mintedRow(), identityOf), TURN_ID,
    'the store row is the surviving identity',
  );
  assert.deepEqual(first.orderedIds, [TURN_ID], 'one prompt item, not two — no second .memda-turn-prompt');
  assert.equal(first.itemsById[CLIENT_ID], undefined, 'the client-minted id is retired onto the store id');

  // Same pair, store row arriving SECOND (the live row was already in the store).
  const second = store({ [CLIENT_ID]: mintedRow() });
  assert.equal(
    helpers.resolveCanonicalItemIdentity(second, durableRow(), identityOf), TURN_ID,
    'the store identity still wins when it arrives second',
  );
  assert.deepEqual(second.orderedIds, [TURN_ID]);
  assert.equal(second.itemsById[CLIENT_ID], undefined);

  // The legacy transport-only twin (exactly one side has a provider id) must keep unifying.
  const legacyStore = store({ [TURN_ID]: { role: 'user', content: PROMPT, timestamp: SERVER_TS, uuid: TURN_ID } });
  assert.equal(
    helpers.resolveCanonicalItemIdentity(legacyStore, { role: 'user', content: PROMPT, timestamp: SERVER_TS, historyRowUuid: STABLE_KEY }, identityOf),
    TURN_ID, 'unchanged: the transport-only twin still unifies',
  );
});

// The negative shapes that keep the rule narrow: identity alone, or text alone, is never enough.
test('the minted/store unification never fires on a different prompt, a distant time, or two minted rows', () => {
  const { window } = loadClient();
  const helpers = window.MemdaSessionRuntimeHelpers;
  const identityOf = (row) => String(row.uuid || row.messageUuid || row.message_uuid || row.id || row.historyRowUuid || '');
  const mintedRow = (overrides = {}) => Object.assign({
    role: 'user', content: PROMPT, timestamp: SERVER_TS,
    uuid: CLIENT_ID, historyRowUuid: CLIENT_ID, historyIndex: 0, kind: 'user_prompt',
  }, overrides);

  const otherText = { orderedIds: [TURN_ID], itemsById: { [TURN_ID]: durableRow() }, itemMetaById: {} };
  assert.equal(
    helpers.resolveCanonicalItemIdentity(otherText, mintedRow({ content: 'Verify the shell script' }), identityOf),
    CLIENT_ID, 'a different prompt is a different submission',
  );
  assert.deepEqual(otherText.orderedIds, [TURN_ID], 'and the store is left alone');

  const distant = { orderedIds: [TURN_ID], itemsById: { [TURN_ID]: durableRow() }, itemMetaById: {} };
  assert.equal(
    helpers.resolveCanonicalItemIdentity(distant, mintedRow({ timestamp: new Date(Date.parse(SERVER_TS) + 30000).toISOString() }), identityOf),
    CLIENT_ID, 'a prompt instant 30 s away is not the same send',
  );

  const twoMinted = { orderedIds: [CLIENT_ID], itemsById: { [CLIENT_ID]: mintedRow() }, itemMetaById: {} };
  assert.equal(
    helpers.resolveCanonicalItemIdentity(twoMinted, mintedRow({ uuid: 'umsg-2f0c0f0e-0000-4000-8000-000000000001' }), identityOf),
    'umsg-2f0c0f0e-0000-4000-8000-000000000001', 'two client rows are two submissions — nothing unifies them',
  );
  assert.deepEqual(twoMinted.orderedIds, [CLIENT_ID], 'and neither is retired by the other');
});

// The same sequence as the failing browser run, end to end through the session: the live open row is
// stamped with the minted identity, the pre-ack page serves that minted row, the reconnect page serves
// the store row. One prompt, one turn.
test('the observed mid-turn sequence (minted page, then store page) draws ONE prompt row', () => {
  const { api, state } = loadClient();
  const ws = mount(api, state);
  const open = seedOpenTurn(api, ws, {});
  open.historyRowUuid = CLIENT_ID; // the failing run's live open row carried the minted id in both fields
  const mintedPageRow = {
    role: 'user', content: PROMPT, timestamp: SERVER_TS,
    uuid: CLIENT_ID, historyRowUuid: CLIENT_ID, historyIndex: 0, kind: 'user_prompt',
  };

  api._injectHistoryForTest(page([mintedPageRow]));
  api._injectHistoryForTest(page([durableRow()]));

  assert.equal(userRows(ws).length, 1, 'the minted row and the store row are one submission');
  assert.equal(promptTurns(api, ws).length, 1, 'exactly one .memda-turn-prompt is drawn');
});

test('renderSession asks for that re-draw once it has re-rendered the message list', () => {
  const source = fs.readFileSync(SESSION_SCRIPT, 'utf8');
  assert.match(
    source,
    /renderMessagesIncrementally\(id, ws, messagesArea, textarea\);[\s\S]{0,80}?liveActivityRedrawAfterRender\(ws\)\) refreshLiveActivity\(/,
    'the rebuild must ask the helper before returning',
  );
});

// --- Two DISTINCT same-text sends within 2 s keep their own pending rows -------------
//
// The text-and-time rule alone is many-to-one: one store row for the FIRST same-text send sits inside
// the 2 s slack of the SECOND send too, so the second pending row was covered (hidden) until its OWN
// store row arrived. A store row may cover at most one pending row; an id on either side (the
// client-minted `umsg-<uuid>`, or the opaque turn id) is matched first and is exact.

const CLIENT_ID_2 = 'umsg-6d1b4c7a-0000-4000-8000-000000000002'; // the SECOND send's client id

const userNameRows = (rows) => (Array.isArray(rows) ? rows : []).filter((m) => m && m.role === 'user');
const pendingRow = (uuid, ms) => ({ role: 'user', content: PROMPT, timestamp: ms, uuid });

test('two same-text sends within 2 s and ONE store row keep two rows (the second send is not swallowed)', () => {
  const { api } = loadClient();
  // The store has only the FIRST send's row; the second send is still pending.
  const merged = api._mergeCapturedOpenTurnForTest([durableRow()], {
    openMessages: [pendingRow(CLIENT_ID, CLIENT_MS), pendingRow(CLIENT_ID_2, CLIENT_MS + 1000)],
  });
  assert.equal(userNameRows(merged).length, 2, 'the store row for send 1 plus the still-pending send 2');
  assert.equal(userNameRows(merged).map((m) => m.uuid).join(','), [TURN_ID, CLIENT_ID_2].join(','),
    'send 1 folded into its store row, send 2 kept as its own pending row');
});

test('two same-text sends within 2 s and TWO store rows fold to two rows, no duplicates', () => {
  const { api } = loadClient();
  const secondSaved = durableRow({
    uuid: 'b'.repeat(64), historyRowUuid: 'c'.repeat(64), timestamp: new Date(CLIENT_MS + 1200).toISOString(),
  });
  const merged = api._mergeCapturedOpenTurnForTest([durableRow(), secondSaved], {
    openMessages: [pendingRow(CLIENT_ID, CLIENT_MS), pendingRow(CLIENT_ID_2, CLIENT_MS + 1000)],
  });
  assert.equal(userNameRows(merged).length, 2, 'each pending send folds into its own store row');
  assert.equal(userNameRows(merged).filter((m) => m.clientOutboxGhost !== true).length, 2);
});

test('a store row carrying the client-minted id covers its send even when the times are outside the slack', () => {
  const { api } = loadClient();
  // lib/session-messages-page/part-01.js surfaces the order_key tail's umsg-<uuid> as `messageUuid`.
  const saved = durableRow({ messageUuid: CLIENT_ID, timestamp: new Date(CLIENT_MS - 30000).toISOString() });
  const merged = api._mergeCapturedOpenTurnForTest([saved], { openMessages: [pendingRow(CLIENT_ID, CLIENT_MS)] });
  assert.equal(userNameRows(merged).length, 1, 'the id is proof of the same submission where time alone would decline');
});

test('with no id on either side the text-and-time fallback still covers exactly one same-text send', () => {
  const { api } = loadClient();
  const merged = api._mergeCapturedOpenTurnForTest([durableRow()], {
    openMessages: [pendingRow(CLIENT_ID, CLIENT_MS), pendingRow(CLIENT_ID_2, CLIENT_MS + 1000)],
  });
  assert.equal(userNameRows(merged).length, 2, 'no id: the first send folds, the second keeps its pending row');
  // The same fallback still declines a store row that predates the send beyond the slack.
  const old = durableRow({ timestamp: new Date(CLIENT_MS - 5000).toISOString() });
  const single = api._mergeCapturedOpenTurnForTest([old], { openMessages: [pendingRow(CLIENT_ID, CLIENT_MS)] });
  assert.equal(userNameRows(single).length, 2, 'a store row 5 s older is a different, earlier send');
});

test('the reconnect hydrate keeps the second same-text pending entry while only the first store row exists', () => {
  const { api, state } = loadClient();
  const ws = mount(api, state);
  ws.messages.push(durableRow()); // the store holds only the FIRST send's row
  ws.messageCount = ws.messages.length;

  api._hydratePromptOutboxEntriesForTest(SESSION_ID, [
    outboxEntry(),
    outboxEntry({ clientMessageId: CLIENT_ID_2, createdAt: CLIENT_MS + 1000 }),
  ]);

  assert.equal(userRows(ws).length, 2, 'the first send\'s store row plus the second send\'s pending bubble');
  assert.equal(promptTurns(api, ws).length, 2);
});

test('the reconnect hydrate folds both same-text sends once both store rows exist', () => {
  const { api, state } = loadClient();
  const ws = mount(api, state);
  ws.messages.push(durableRow(), durableRow({
    uuid: 'b'.repeat(64), historyRowUuid: 'c'.repeat(64), timestamp: new Date(CLIENT_MS + 1200).toISOString(),
  }));
  ws.messageCount = ws.messages.length;

  api._hydratePromptOutboxEntriesForTest(SESSION_ID, [
    outboxEntry(),
    outboxEntry({ clientMessageId: CLIENT_ID_2, createdAt: CLIENT_MS + 1000 }),
  ]);

  assert.equal(userRows(ws).length, 2, 'no ghost is hydrated beside either stored row');
  assert.equal(promptTurns(api, ws).length, 2);
});

test('a later send\'s exact id wins its own store row over an earlier same-text send\'s text match', () => {
  const { api } = loadClient();
  // The one store row is the SECOND send's -- its order_key tail echoes that send's client id
  // (lib/session-messages-page/part-01.js surfaces it as `messageUuid`). The id must be matched over
  // the whole group before text, so the OLDER send cannot steal the row by text.
  const secondSaved = durableRow({ messageUuid: CLIENT_ID_2, timestamp: new Date(CLIENT_MS + 1000).toISOString() });
  const merged = api._mergeCapturedOpenTurnForTest([secondSaved], {
    openMessages: [pendingRow(CLIENT_ID, CLIENT_MS), pendingRow(CLIENT_ID_2, CLIENT_MS + 1000)],
  });
  const ids = userNameRows(merged).map((m) => m.uuid);
  assert.equal(ids.length, 2);
  assert.ok(ids.includes(CLIENT_ID), 'the earlier send keeps its pending row (its save has not arrived)');
  assert.ok(ids.includes(TURN_ID), 'the later send folded into its own id-matched store row');
});

test('the same group folds the EARLIER send when the store row carries that send\'s id', () => {
  const { api } = loadClient();
  const firstSaved = durableRow({ messageUuid: CLIENT_ID, timestamp: new Date(CLIENT_MS).toISOString() });
  const merged = api._mergeCapturedOpenTurnForTest([firstSaved], {
    openMessages: [pendingRow(CLIENT_ID, CLIENT_MS), pendingRow(CLIENT_ID_2, CLIENT_MS + 1000)],
  });
  const ids = userNameRows(merged).map((m) => m.uuid);
  assert.equal(ids.length, 2);
  assert.ok(ids.includes(TURN_ID), 'the earlier send folded into its own id-matched store row');
  assert.ok(ids.includes(CLIENT_ID_2), 'the later send keeps its pending row');
});

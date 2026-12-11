'use strict';

// Sequences of
// {live-append, prepend, around, newer, replace, ghost-upsert} x {keyed, unkeyed-legacy} rows
// must all end with ZERO transcript order inversions (countTranscriptOrderInversions, the
// unchanged counter) and ZERO uuid duplicates in the rendered list — and for fully-keyed
// input the funnel's forced-repair path must never fire (the canonical comparator sort alone
// produces monotonic output; the bounded re-sort is a backstop, not the mechanism).
//
// Same vm-load + HistoryOperationController auto-dispatch harness as
// tests/memda-conv-order-inversion-repro.test.js (see that file for why handleHistory is
// driven through the real transport-admission plumbing rather than reimplemented, and why the
// live push uses WS._applyHistoryLifecycleEventForTest — the exact function handleResponse
// calls — instead of dragging in handleResponse's DOM render pipeline).

const assert = require('node:assert/strict');
const test = require('node:test');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');

const { loadMemdaSessionDependencies } = require('./helpers/load-memda-session-dependencies');

function loadMemdaSession() {
  const code = fs.readFileSync(path.join(__dirname, '../public/js/memda-session.js'), 'utf8');
  const state = { sessions: new Map(), activeTab: null };
  const sandbox = {
    window: { confirm: () => true, CTM_MEMDA_HISTORY_HTTP_FALLBACK: false },
    document: { getElementById: () => null },
    navigator: { clipboard: {} },
    localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    setTimeout: () => 0, clearTimeout: () => {}, setInterval: () => 0, clearInterval: () => {},
    requestAnimationFrame: () => 0, cancelAnimationFrame: () => {},
    fetch: () => Promise.resolve({ ok: true, json: () => Promise.resolve({}) }),
    send: () => {},
    state,
    escHtml: (s) => s,
    DOMPurify: { sanitize: (s) => s },
    console,
  };
  sandbox.globalThis = sandbox;
  sandbox.self = sandbox;
  loadMemdaSessionDependencies(sandbox);
  vm.runInNewContext(code, sandbox);
  const WS = sandbox.window.MemdaSession;
  const deliverOwnedHistory = WS.handleHistory;
  WS.handleHistory = (payload) => {
    const ws = WS.getState(payload.id);
    const requestId = Number(payload.historyRequestId || 0);
    const mode = String(payload.mode || 'replace');
    const existing = ws.historyOperationController.operation(requestId);
    if (requestId > 0 && (!existing || existing.status !== 'pending')) {
      const operation = ws.historyOperationController.dispatch({
        mode,
        lane: mode === 'prepend' ? 'older' : (mode === 'newer' || mode === 'append' ? 'newer' : 'history'),
        transport: 'websocket',
        timelineIdentity: ws.historyLifecycle?.key?.timelineIdentity || null,
        cursor: payload.request?.requestedCursor
          ?? payload.before ?? payload.afterCursor ?? payload.historyWatermark ?? payload.around ?? null,
        requestedGeneration: Number(payload.request?.requestedGeneration
          ?? payload.projectionEpoch ?? ws._historyProjectionEpoch ?? 0),
        requestedOrderingGeneration: Number(payload.request?.requestedOrderingGeneration
          ?? payload.orderingEpoch ?? ws._historyOrderingEpoch ?? 0),
        newCycle: mode === 'replace' || mode === 'around',
        timeoutMs: 0,
      }).operation;
      payload.historyRequestId = operation.requestId;
      payload.historyContractVersion = operation.contractVersion;
      payload.historyCycleId = operation.cycleId;
      payload.historyMode = operation.mode;
      payload.requestedGeneration = operation.requestedGeneration;
      payload.requestedOrderingGeneration = operation.requestedOrderingGeneration;
      payload.requestedCursor = operation.cursor;
    }
    return deliverOwnedHistory(payload);
  };
  return { WS, state };
}

function seedSession(state, id) {
  state.sessions.set(id, { id, meta: { type: 'memda' } });
}

// keyed=true rows carry the durable server orderKey ('0:' bucket) AND historyIndex; keyed=false
// models unkeyed-legacy page rows (finite historyIndex only, no order_key exposed).
function durableRow(role, uuid, historyIndex, keyed) {
  const row = {
    role,
    content: uuid,
    uuid,
    historyRowUuid: uuid,
    historyIndex,
    messageIndex: historyIndex,
    timestamp: historyIndex + 1,
  };
  if (keyed) row.orderKey = '0:' + String(historyIndex).padStart(8, '0');
  return row;
}

function uuidDuplicateCount(messages) {
  const seen = Object.create(null);
  let dups = 0;
  for (const msg of messages) {
    if (!msg || !msg.uuid) continue;
    if (seen[msg.uuid]) dups++;
    seen[msg.uuid] = true;
  }
  return dups;
}

function assertClean(WS, ws, step) {
  assert.equal(
    WS.countTranscriptOrderInversions(ws.messages), 0,
    `${step}: zero transcript order inversions — got order `
    + JSON.stringify(ws.messages.map((m) => m && m.uuid)));
  assert.equal(uuidDuplicateCount(ws.messages), 0, `${step}: zero uuid duplicates`);
}

function pushLive(WS, ws, item) {
  // The two halves of every real live push site (e.g. handleResponse, handleUser,
  // appendStoppedTurnActivity): funnel live-append into ws.messages + registration of the
  // same object into the lifecycle canonical store.
  WS._applyTranscriptMutationForTest(ws, { kind: 'live-append', message: item });
  const applied = WS._applyHistoryLifecycleEventForTest(ws.historyLifecycle, {
    item,
    timelineIdentity: ws.historyLifecycle.key.timelineIdentity,
    generation: ws.historyLifecycle.coverage.generation,
  });
  assert.equal(applied.applied, true, 'live push must be accepted into the canonical store');
  return item;
}

function runMatrix(keyed) {
  const label = keyed ? 'keyed' : 'unkeyed-legacy';
  const { WS, state } = loadMemdaSession();
  const SESSION_ID = `funnel-matrix-${label}`;
  seedSession(state, SESSION_ID);
  let requestId = 0;

  // replace seed with holes: u2, a3, u6 (historyIndex 0,1,4,5,7 not yet loaded).
  WS.handleHistory({
    id: SESSION_ID,
    historyRequestId: ++requestId,
    messages: [
      durableRow('user', 'u2', 2, keyed),
      durableRow('assistant', 'a3', 3, keyed),
      durableRow('user', 'u6', 6, keyed),
    ],
    total: 8,
  });
  const ws = WS.getState(SESSION_ID);
  assertClean(WS, ws, `${label}: replace seed`);

  // live-append: two unkeyed live rows (assistant then activity-style user echo).
  const liveA = pushLive(WS, ws, {
    role: 'assistant', content: 'live answer', uuid: 'live-a', timestamp: Date.now(), toolCalls: [],
  });
  const liveB = pushLive(WS, ws, {
    role: 'user', content: 'live echo', uuid: 'live-b', timestamp: Date.now(),
  });
  assert.ok(Number.isFinite(Number(liveA._liveArrivalSeq)), 'live row A carries an arrival stamp');
  assert.ok(liveB._liveProvisional === true, 'live row B is marked provisional');
  assert.ok(Number(liveB._liveArrivalSeq) > Number(liveA._liveArrivalSeq),
    'arrival ordinals are monotonic across live pushes');
  assertClean(WS, ws, `${label}: after live-append`);

  // around page fills the interior hole (4,5) — must land BELOW nothing durable it follows
  // and ABOVE both live rows.
  WS.handleHistory({
    id: SESSION_ID,
    historyRequestId: ++requestId,
    mode: 'around',
    messages: [durableRow('assistant', 'a4', 4, keyed), durableRow('user', 'u5', 5, keyed)],
    total: 8,
    hasMore: true,
    hasMoreNewer: true,
  });
  assertClean(WS, ws, `${label}: after around page`);
  {
    const uuids = ws.messages.map((m) => m && m.uuid);
    assert.ok(uuids.indexOf('a4') < uuids.indexOf('live-a'),
      `${label}: durable around-page row sorts before the earlier-pushed live row`);
    assert.ok(uuids.indexOf('live-a') < uuids.indexOf('live-b'),
      `${label}: live rows keep arrival order at the tail`);
  }

  // newer page appends the durable tail row (7).
  WS.handleHistory({
    id: SESSION_ID,
    historyRequestId: ++requestId,
    mode: 'newer',
    messages: [durableRow('assistant', 'a7', 7, keyed)],
    total: 8,
    hasMoreNewer: false,
  });
  assertClean(WS, ws, `${label}: after newer page`);

  // prepend page delivers the head rows (0,1).
  WS.handleHistory({
    id: SESSION_ID,
    historyRequestId: ++requestId,
    mode: 'prepend',
    messages: [durableRow('user', 'u0', 0, keyed), durableRow('assistant', 'a1', 1, keyed)],
    total: 8,
    hasMore: false,
  });
  assertClean(WS, ws, `${label}: after prepend page`);
  {
    const uuids = ws.messages.map((m) => m && m.uuid);
    assert.equal(uuids[0], 'u0', `${label}: prepended head row is first`);
    assert.ok(uuids.indexOf('a7') < uuids.indexOf('live-a'),
      `${label}: every durable row still sorts before every live row`);
  }

  // replace with the full durable window (0..7) — the replace funnel path.
  WS.handleHistory({
    id: SESSION_ID,
    historyRequestId: ++requestId,
    messages: [0, 1, 2, 3, 4, 5, 6, 7].map((i) => durableRow(i % 2 ? 'assistant' : 'user', ['u0', 'a1', 'u2', 'a3', 'a4', 'u5', 'u6', 'a7'][i], i, keyed)),
    total: 8,
  });
  assertClean(WS, ws, `${label}: after full replace`);

  // ghost-upsert: a pending ghost with a NEW uuid appends at the tail with a live stamp;
  // a ghost whose uuid already has a row is a no-op (the twin keeps its position, no duplicate).
  const withNewGhost = WS._insertOutboxGhostForTest(ws.messages, {
    role: 'user', uuid: 'ghost-new', content: 'pending', timestamp: 1, clientOutboxGhost: true,
  });
  assert.equal(withNewGhost[withNewGhost.length - 1].uuid, 'ghost-new',
    `${label}: a new ghost appends at the tail even with an OLDER timestamp than every durable row`);
  assert.equal(uuidDuplicateCount(withNewGhost), 0, `${label}: ghost append introduces no duplicate`);
  assert.equal(WS.countTranscriptOrderInversions(withNewGhost), 0,
    `${label}: ghost append introduces no inversion`);
  const beforeTwin = ws.messages.map((m) => m && m.uuid);
  const withTwinGhost = WS._insertOutboxGhostForTest(ws.messages, {
    role: 'user', uuid: 'u5', content: 'retyped', timestamp: 999, clientOutboxGhost: true,
  });
  assert.deepEqual(withTwinGhost.map((m) => m && m.uuid), beforeTwin,
    `${label}: a ghost whose uuid already exists upserts (twin keeps its position, nothing inserted)`);

  return ws;
}

test('keyed matrix — every {live-append, prepend, around, newer, replace, ghost-upsert} '
  + 'sequence ends monotonic with zero uuid duplicates and ZERO forced repairs', () => {
  const ws = runMatrix(true);
  assert.equal(Number(ws._convOrderForcedRepairTotal || 0), 0,
    'fully-keyed input must never trip the bounded forced-repair backstop');
});

test('unkeyed-legacy matrix — historyIndex-only rows end monotonic with zero uuid '
  + 'duplicates', () => {
  runMatrix(false);
});

test('durable-first then live-late response delivery upserts activity and answer twins instead of appending a fourth row', () => {
  const { WS, state } = loadMemdaSession();
  const id = 'durable-first-live-late';
  seedSession(state, id);
  const ws = WS.getState(id);
  const durableUser = durableRow('user', 'prompt-1', 0, true);
  const durableActivity = {
    role: 'system', liveActivity: true,
    content: 'Memda activity log for this prompt.',
    timestamp: 2,
    historyIndex: 1,
    orderKey: '0:00000001',
    metadata: {
      source: 'memda-completed-turn-activity', completed: true,
      ownerMessageUuid: 'prompt-1',
    },
  };
  const durableAnswer = durableRow('assistant', 'answer-1', 2, true);
  durableAnswer.content = 'durable answer';
  ws.messages = [durableUser, durableActivity, durableAnswer];
  ws.auditMessages = ws.messages.slice();

  const liveActivity = {
    role: 'system', liveActivity: true,
    content: 'Memda activity log for this prompt.',
    timestamp: 2,
    toolCalls: [{ name: 'read_file', status: 'done' }],
    metadata: {
      source: 'memda-live-completed-turn-activity', completed: true,
      turnId: 'prompt-1',
    },
  };
  const liveAnswer = {
    role: 'assistant', uuid: 'answer-1', content: 'live answer', timestamp: 3,
  };

  WS._applyTranscriptMutationForTest(ws, { kind: 'live-append', message: liveActivity });
  WS._applyTranscriptMutationForTest(ws, { kind: 'live-append', message: liveAnswer });

  assert.equal(ws.messages.length, 3);
  assert.equal(ws.auditMessages.length, 3);
  assert.equal(ws.messages.filter((message) => message.liveActivity).length, 1);
  assert.equal(ws.messages.filter((message) => message.uuid === 'answer-1').length, 1);
  assert.equal(ws.messages[1].toolCalls[0].name, 'read_file', 'the richer live activity wins');
  assert.equal(ws.messages[1].historyIndex, 1, 'the live winner adopts the durable position');
  assert.equal(ws.messages[2].content, 'live answer');
  assert.equal(ws.messages[2].historyIndex, 2, 'the live answer adopts the durable position');
});

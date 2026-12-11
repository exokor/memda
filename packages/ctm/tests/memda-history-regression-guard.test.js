'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');

const { chooseAuthoritativeMemdaHistory } = require('../lib/memda-session-cache');
const { ADMISSION_RESULTS, wsSend } = require('../lib/ws-send-admission');
const { loadMemdaSessionDependencies } = require('./helpers/load-memda-session-dependencies');

// Load the browser IIFE (public/js/memda-session.js) under minimal stubs so we
// can drive handleHistory in Node. getElementById returns null so every render
// gate early-returns, and we expose `state` so a test can seed a session and read
// back its memdaState. The Memda jsonl is append-only, so the durable LINEAR
// history handed to handleHistory only ever grows — the regression guard refuses
// a refetch whose durable count drops below the high-watermark.
function loadMemdaSession(fetchImpl, sendImpl) {
  const code = fs.readFileSync(path.join(__dirname, '../public/js/memda-session.js'), 'utf8');
  const state = { sessions: new Map(), activeTab: null };
  const sandbox = {
    window: { confirm: () => true, CTM_MEMDA_HISTORY_HTTP_FALLBACK: false },
    document: { getElementById: () => null },
    navigator: { clipboard: {} },
    localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    setTimeout: () => 0, clearTimeout: () => {}, setInterval: () => 0, clearInterval: () => {},
    requestAnimationFrame: () => 0, cancelAnimationFrame: () => {},
    fetch: fetchImpl || (() => Promise.resolve({ ok: true, json: () => Promise.resolve({}) })),
    send: sendImpl || (() => {}),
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
  return { WS, state, deliverHistory: deliverOwnedHistory };
}

function seedSession(state, id) {
  state.sessions.set(id, { id, meta: { type: 'memda' } });
}

// Durable identity participates in lifecycle dedup, while the missing display uuid
// keeps these fixtures on the linear rendering path.
function msg(role, content, identity) {
  return { role, content, historyRowUuid: identity || `test-row:${role}:${content}` };
}
// Tree message — carries uuid/parentUuid so applyTreeProjection engages.
function tmsg(role, content, uuid, parentUuid) {
  return { role, content, uuid, parentUuid: parentUuid || null, displayParentUuid: parentUuid || '' };
}

function sanitizedIncidentShape({ name, total, diagnosticTail, rootPromptIndexes }) {
  const rows = [];
  const realRows = total - diagnosticTail;
  const roots = new Set(rootPromptIndexes);
  for (let index = 0; index < total; index++) {
    const uuid = `${name}-row-${index}`;
    const diagnostic = index >= realRows;
    const role = diagnostic ? 'system' : (index % 2 === 0 ? 'user' : 'assistant');
    const explicitRoot = index === 0 || diagnostic || (role === 'user' && roots.has(index));
    rows.push({
      role,
      content: diagnostic ? `Memda runtime: sanitized diagnostic ${index - realRows}` : `${name} message ${index}`,
      timestamp: diagnostic ? 0 : index + 1,
      uuid,
      historyRowUuid: uuid,
      historyIndex: index,
      messageIndex: index,
      orderKey: String(index).padStart(8, '0'),
      displayParentUuid: explicitRoot ? '' : `${name}-row-${index - 1}`,
      runtimeDiagnostic: diagnostic ? { severity: 'error', eventType: 'sanitized_failure' } : undefined,
    });
  }
  return rows;
}

function populate(WS, id, messages, requestId) {
  WS.handleHistory({ id, historyRequestId: requestId || 1, messages });
  return WS.getState(id);
}

test('idle partial refetch does NOT wipe a complete render', () => {
  const { WS, state } = loadMemdaSession();
  const id = 's1';
  seedSession(state, id);
  let ws = populate(WS, id, [msg('user', 'q1'), msg('assistant', 'a1'), msg('user', 'q2'), msg('assistant', 'a2')], 1);
  assert.equal(ws.messages.length, 4);
  assert.equal(ws._durableHistoryWatermark, 4);

  // A stray refetch (higher requestId) returns only the prompt.
  WS.handleHistory({ id, historyRequestId: 2, messages: [msg('user', 'q2')] });
  ws = WS.getState(id);
  assert.equal(ws.messages.length, 4, 'complete render is retained, not collapsed to the prompt');
  assert.equal(ws.historyStatus, 'loaded', 'history marked loaded so no retry storm');
});

test('empty refetch does NOT wipe (durable set never shrinks to zero)', () => {
  const { WS, state } = loadMemdaSession();
  const id = 's1b';
  seedSession(state, id);
  populate(WS, id, [msg('user', 'q1'), msg('assistant', 'a1')], 1);
  WS.handleHistory({ id, historyRequestId: 2, messages: [] });
  assert.equal(WS.getState(id).messages.length, 2);
});

test('an unowned degraded reply cannot fail the active history request', () => {
  const { WS, state, deliverHistory } = loadMemdaSession();
  const id = 'unowned-degraded';
  seedSession(state, id);
  const ws = WS.getState(id);
  ws.historyRequestId = 2;
  const operation = ws.historyOperationController.dispatch({
    mode: 'replace', lane: 'history', transport: 'websocket',
    requestedGeneration: 1, newCycle: true, timeoutMs: 0,
  }).operation;

  deliverHistory({
    id,
    historyRequestId: 0,
    degraded: true,
    degradedReason: 'pool_timeout',
    messages: [],
  });

  assert.equal(ws.historyOperationController.operation(operation.requestId).status, 'pending');
  assert.equal(ws.historyOperationController.isLanePending('history'), true);
  assert.notEqual(ws.historyStatus, 'error');
  assert.equal(ws.historyLifecycle.lastError, null);
});

test('growth refetch applies and raises the watermark', () => {
  const { WS, state } = loadMemdaSession();
  const id = 's2';
  seedSession(state, id);
  populate(WS, id, [msg('user', 'q1'), msg('assistant', 'a1'), msg('user', 'q2'), msg('assistant', 'a2')], 1);

  WS.handleHistory({ id, historyRequestId: 2, messages: [
    msg('user', 'q1'), msg('assistant', 'a1'), msg('user', 'q2'),
    msg('assistant', 'a2'), msg('user', 'q3'), msg('assistant', 'a3'),
  ] });
  const ws = WS.getState(id);
  assert.equal(ws.messages.length, 6);
  assert.equal(ws._durableHistoryWatermark, 6);
});

test('newest-page refresh preserves older pages already loaded for the same projection', () => {
  const { WS, state } = loadMemdaSession();
  const id = 'tail-refresh-preserves-prepends';
  seedSession(state, id);
  const older = [
    tmsg('user', 'q1', 'u1', null),
    tmsg('assistant', 'a1', 'a1', 'u1'),
  ];
  const newest = [
    tmsg('user', 'q2', 'u2', 'a1'),
    tmsg('assistant', 'a2', 'a2', 'u2'),
  ];

  WS.handleHistory({
    id,
    historyRequestId: 1,
    messages: newest,
    total: 4,
    windowStart: 2,
    windowEnd: 4,
    hasMore: true,
    olderCursor: 'before-u2',
    projection: { valid: true, status: 'valid', epoch: 7 },
  });
  WS.handleHistory({
    id,
    historyRequestId: 1,
    mode: 'prepend',
    messages: older,
    total: 4,
    windowStart: 0,
    windowEnd: 2,
    hasMore: false,
    olderCursor: null,
    projection: { valid: true, status: 'valid', epoch: 7 },
  });
  assert.deepEqual(Array.from(WS.getState(id).auditMessages, (message) => message.content), [
    'q1', 'a1', 'q2', 'a2',
  ]);

  WS.handleHistory({
    id,
    historyRequestId: 2,
    messages: newest,
    total: 4,
    windowStart: 2,
    windowEnd: 4,
    hasMore: true,
    olderCursor: 'before-u2',
    projection: { valid: true, status: 'valid', epoch: 7 },
  });
  const ws = WS.getState(id);
  assert.deepEqual(Array.from(ws.auditMessages, (message) => message.content), [
    'q1', 'a1', 'q2', 'a2',
  ], 'an ordinary tail refresh must not discard the loaded older prefix');
  assert.equal(ws._histHasOlder, false, 'the retained prefix still reaches the beginning of history');
  assert.equal(ws._histOldestOffset, 4);
});

test('newest-page refresh without identity overlap preserves every loaded durable identity', () => {
  const { WS, state } = loadMemdaSession();
  const id = 'tail-refresh-without-overlap';
  seedSession(state, id);
  const older = [
    tmsg('user', 'q1', 'u1', null),
    tmsg('assistant', 'a1', 'a1', 'u1'),
  ];
  const previousTail = [
    tmsg('user', 'q2', 'u2', 'a1'),
    tmsg('assistant', 'a2', 'a2', 'u2'),
  ];
  WS.handleHistory({
    id,
    historyRequestId: 1,
    messages: previousTail,
    total: 4,
    windowStart: 2,
    windowEnd: 4,
    hasMore: true,
    projection: { valid: true, status: 'valid', epoch: 7, orderingEpoch: 2 },
  });
  WS.handleHistory({
    id,
    historyRequestId: 1,
    mode: 'prepend',
    messages: older,
    total: 4,
    windowStart: 0,
    windowEnd: 2,
    hasMore: false,
    projection: { valid: true, status: 'valid', epoch: 7, orderingEpoch: 2 },
  });

  const unrelatedTail = [
    tmsg('user', 'q9', 'u9', null),
    tmsg('assistant', 'a9', 'a9', 'u9'),
  ];
  WS.handleHistory({
    id,
    historyRequestId: 2,
    messages: unrelatedTail,
    total: 6,
    windowStart: 4,
    windowEnd: 6,
    hasMore: true,
    olderCursor: 'before-u9',
    projection: { valid: true, status: 'valid', epoch: 7, orderingEpoch: 2 },
  });
  const ws = WS.getState(id);
  assert.deepEqual(Array.from(ws.auditMessages, (message) => message.content), [
    'q1', 'a1', 'q2', 'a2', 'q9', 'a9',
  ]);
  assert.equal(ws._histHasOlder, false);
  assert.deepEqual(Array.from(ws._histLoadedRanges, (range) => Array.from(range)), [[0, 6]]);
});

test('three sanitized incident shapes survive initial load, every prepend, refresh, around jump, and return', () => {
  const fixtures = [
    { name: 'shape-a', total: 123, diagnosticTail: 46, rootPromptIndexes: [0, 30, 60] },
    { name: 'shape-b', total: 179, diagnosticTail: 82, rootPromptIndexes: [0, 30, 60] },
    { name: 'shape-c', total: 42, diagnosticTail: 10, rootPromptIndexes: [0, 20] },
  ];

  for (const fixture of fixtures) {
    const outbound = [];
    const { WS, state } = loadMemdaSession(undefined, (message) => outbound.push(message));
    seedSession(state, fixture.name);
    const rows = sanitizedIncidentShape(fixture);
    const tailStart = Math.max(0, rows.length - 60);
    WS.handleHistory({
      id: fixture.name,
      historyRequestId: 1,
      messages: rows.slice(tailStart),
      total: rows.length,
      windowStart: tailStart,
      windowEnd: rows.length,
      hasMore: tailStart > 0,
      olderCursor: tailStart > 0 ? `before-${tailStart}` : null,
      projection: { valid: true, status: 'valid', epoch: 7, orderingEpoch: 2 },
    });

    let ws = WS.getState(fixture.name);
    assert.equal(ws.historyView, 'branch', `${fixture.name}: initial view`);
    assert.equal(ws.messages.length, rows.length - tailStart, `${fixture.name}: complete visible tail`);
    let loadedStart = tailStart;
    while (loadedStart > 0) {
      const pageStart = Math.max(0, loadedStart - 60);
      const beforeVisible = ws.messages.length;
      WS.handleHistory({
        id: fixture.name,
        historyRequestId: 1,
        mode: 'prepend',
        messages: rows.slice(pageStart, loadedStart),
        total: rows.length,
        windowStart: pageStart,
        windowEnd: loadedStart,
        hasMore: pageStart > 0,
        olderCursor: pageStart > 0 ? `before-${pageStart}` : null,
        projection: { valid: true, status: 'valid', epoch: 7, orderingEpoch: 2 },
      });
      ws = WS.getState(fixture.name);
      assert.equal(ws.historyView, 'branch', `${fixture.name}: prepend view remains sticky`);
      assert.equal(ws.messages.length, beforeVisible + loadedStart - pageStart,
        `${fixture.name}: prepend visibly adds every row`);
      loadedStart = pageStart;
    }
    assert.equal(ws.messages.length, rows.length, `${fixture.name}: all history visible`);
    assert.equal(ws.historyIntegrityError, '', `${fixture.name}: no integrity fallback`);

    WS.handleHistory({
      id: fixture.name,
      historyRequestId: 2,
      messages: rows.slice(tailStart),
      total: rows.length,
      windowStart: tailStart,
      windowEnd: rows.length,
      hasMore: tailStart > 0,
      olderCursor: tailStart > 0 ? `before-${tailStart}` : null,
      projection: { valid: true, status: 'valid', epoch: 7, orderingEpoch: 2 },
    });
    ws = WS.getState(fixture.name);
    assert.equal(ws._durableHistoryRows.length, rows.length, `${fixture.name}: refresh keeps scrollback`);

    WS.handleHistory({
      id: fixture.name,
      historyRequestId: 2,
      mode: 'around',
      messages: rows.slice(0, Math.min(60, rows.length)),
      total: rows.length,
      windowStart: 0,
      windowEnd: Math.min(60, rows.length),
      hasMore: false,
      olderCursor: null,
      hasMoreNewer: rows.length > 60,
      newerCursor: rows.length > 60 ? 'after-first-window' : null,
      projection: { valid: true, status: 'valid', epoch: 7, orderingEpoch: 2 },
    });
    ws = WS.getState(fixture.name);
    assert.equal(ws._durableHistoryRows.length, rows.length, `${fixture.name}: around jump is additive`);
    assert.equal(ws._histHasNewer, rows.length > 60, `${fixture.name}: newer direction retained`);

    WS.jumpHistoryToPresent(fixture.name);
    const presentRequest = outbound.find((message) => message.reason === 'memda-history-jump-present');
    if (rows.length > 60) {
      assert.deepEqual(
        presentRequest && { mode: presentRequest.mode, offset: presentRequest.offset },
        { mode: 'replace', offset: 0 },
        `${fixture.name}: return-to-present requests the unloaded tail`,
      );
    } else {
      assert.equal(presentRequest, undefined,
        `${fixture.name}: a fully loaded history does not refetch its tail`);
    }
    WS.handleHistory({
      id: fixture.name,
      historyRequestId: WS.getState(fixture.name).historyRequestId,
      messages: rows.slice(tailStart),
      total: rows.length,
      windowStart: tailStart,
      windowEnd: rows.length,
      hasMore: tailStart > 0,
      olderCursor: tailStart > 0 ? `before-${tailStart}` : null,
      hasMoreNewer: false,
      newerCursor: null,
      projection: { valid: true, status: 'valid', epoch: 7, orderingEpoch: 2 },
    });
    ws = WS.getState(fixture.name);
    assert.equal(ws._durableHistoryRows.length, rows.length, `${fixture.name}: return keeps loaded set`);
    assert.equal(ws.messages.at(-1).historyRowUuid, rows.at(-1).historyRowUuid,
      `${fixture.name}: latest durable row remains visible`);
  }
});

test('ordering epoch recovery refills the previously loaded depth page by page', () => {
  const outbound = [];
  const { WS, state } = loadMemdaSession(undefined, (message) => outbound.push(message));
  const id = 'ordering-epoch-refill';
  seedSession(state, id);
  const rows = sanitizedIncidentShape({
    name: id,
    total: 120,
    diagnosticTail: 8,
    rootPromptIndexes: [0, 30, 60],
  });
  WS.handleHistory({
    id,
    historyRequestId: 1,
    messages: rows.slice(60),
    total: rows.length,
    windowStart: 60,
    windowEnd: 120,
    hasMore: true,
    olderCursor: 'epoch-2-before-60',
    projection: { valid: true, status: 'valid', epoch: 7, orderingEpoch: 2 },
  });
  WS.handleHistory({
    id,
    historyRequestId: 1,
    mode: 'prepend',
    messages: rows.slice(0, 60),
    total: rows.length,
    windowStart: 0,
    windowEnd: 60,
    hasMore: false,
    olderCursor: null,
    projection: { valid: true, status: 'valid', epoch: 7, orderingEpoch: 2 },
  });
  assert.equal(WS.getState(id)._durableHistoryRows.length, 120);
  const beforeRejectedGeneration = WS.getState(id).historyLifecycle;
  const beforeRejectedCanonicalIds = beforeRejectedGeneration.canonical.orderedIds.slice();
  const beforeRejectedCoverage = {
    generation: beforeRejectedGeneration.coverage.generation,
    orderingGeneration: beforeRejectedGeneration.coverage.orderingGeneration,
  };

  WS.handleHistory({
    id,
    historyRequestId: 1,
    mode: 'prepend',
    messages: [],
    total: rows.length,
    hasMore: true,
    projection: { valid: true, status: 'valid', epoch: 7, orderingEpoch: 3 },
  });
  const reconcileRequest = outbound.find((message) => message.reason === 'memda-history-generation-changed');
  assert.deepEqual(
    reconcileRequest && {
      mode: reconcileRequest.mode,
      offset: reconcileRequest.offset,
      limit: reconcileRequest.limit,
    },
    { mode: 'replace', offset: 0, limit: 60 },
  );
  const afterRejectedGeneration = WS.getState(id);
  assert.equal(afterRejectedGeneration._historyReconcileDepth, 120);
  assert.deepEqual(
    afterRejectedGeneration.historyLifecycle.canonical.orderedIds,
    beforeRejectedCanonicalIds,
    'a rejected ordering generation must not mutate canonical item identity or order',
  );
  assert.deepEqual({
    generation: afterRejectedGeneration.historyLifecycle.coverage.generation,
    orderingGeneration: afterRejectedGeneration.historyLifecycle.coverage.orderingGeneration,
  }, beforeRejectedCoverage, 'a rejected ordering generation must not advance canonical coverage');

  WS.handleHistory({
    id,
    historyRequestId: WS.getState(id).historyRequestId,
    messages: rows.slice(60),
    total: rows.length,
    windowStart: 60,
    windowEnd: 120,
    hasMore: true,
    olderCursor: 'epoch-3-before-60',
    projection: { valid: true, status: 'valid', epoch: 7, orderingEpoch: 3 },
  });
  const refillRequest = outbound.find((message) => (
    message.reason === 'memda-history-older' && message.before === 'epoch-3-before-60'
  ));
  assert.ok(refillRequest, 'the bounded replacement automatically requests the remaining depth');

  WS.handleHistory({
    id,
    historyRequestId: WS.getState(id).historyRequestId,
    mode: 'prepend',
    messages: rows.slice(0, 60),
    total: rows.length,
    windowStart: 0,
    windowEnd: 60,
    hasMore: false,
    olderCursor: null,
    projection: { valid: true, status: 'valid', epoch: 7, orderingEpoch: 3 },
  });
  const recovered = WS.getState(id);
  assert.equal(recovered._durableHistoryRows.length, 120);
  assert.equal(recovered._historyReconcileDepth, 0);
  assert.deepEqual(Array.from(recovered._histLoadedRanges, (range) => Array.from(range)), [[0, 120]]);
});

test('watermark append retains raw diagnostics and an in-flight prompt', () => {
  const { WS, state } = loadMemdaSession();
  const id = 'append-retains-raw-and-live';
  seedSession(state, id);
  WS.handleHistory({
    id,
    historyRequestId: 1,
    total: 3,
    messages: [
      tmsg('user', 'settled prompt', 'u1', null),
      tmsg('assistant', 'settled answer', 'a1', 'u1'),
      {
        role: 'system',
        content: 'Memda runtime: settled diagnostic',
        timestamp: 0,
        uuid: 'd1',
        historyRowUuid: 'row-d1',
      },
    ],
    projection: { valid: true, status: 'valid', epoch: 7 },
  });

  const ws = WS.getState(id);
  WS.upsertUserMessageById(ws, {
    uuid: 'umsg-live',
    content: 'live prompt',
    timestamp: '2026-07-23T08:00:00.000Z',
  });
  ws.isGenerating = true;
  ws._currentAssistant = {
    role: 'assistant',
    toolCalls: [{ name: 'think', status: 'working', summary: 'Memda is thinking' }],
  };

  WS.handleHistory({
    id,
    historyRequestId: 1,
    mode: 'append',
    total: 4,
    messages: [{
      role: 'system',
      content: 'Memda runtime: appended diagnostic',
      timestamp: 0,
      uuid: 'd2',
      historyRowUuid: 'row-d2',
    }],
    projection: { valid: true, status: 'valid', epoch: 7 },
  });

  const after = WS.getState(id);
  assert.deepEqual(Array.from(after._durableHistoryRows, (message) => message.historyRowUuid || message.uuid), [
    'u1', 'a1', 'row-d1', 'row-d2',
  ]);
  assert.equal(after.messages.at(-1).uuid, 'umsg-live');
  assert.equal(after.isGenerating, true);
});

test('equal-size content enrichment applies (not blocked)', () => {
  const { WS, state } = loadMemdaSession();
  const id = 's3';
  seedSession(state, id);
  populate(WS, id, [msg('user', 'q1'), msg('assistant', 'draft', 'assistant-row')], 1);

  WS.handleHistory({
    id,
    historyRequestId: 2,
    messages: [msg('user', 'q1'), msg('assistant', 'final enriched answer', 'assistant-row')],
  });
  const ws = WS.getState(id);
  assert.equal(ws.messages.length, 2);
  assert.equal(ws.messages[1].content, 'final enriched answer', 'enriched assistant content is applied');
});

test('first load (empty -> populated) always applies', () => {
  const { WS, state } = loadMemdaSession();
  const id = 's3b';
  seedSession(state, id);
  const ws = populate(WS, id, [msg('user', 'q1'), msg('assistant', 'a1')], 1);
  assert.equal(ws.messages.length, 2);
});

test('invalid projection waits for repair failure ack before degrading to complete audit order', () => {
  const sent = [];
  const { WS, state } = loadMemdaSession(null, (message) => sent.push(message));
  const id = 'invalid-projection';
  seedSession(state, id);
  WS.handleHistory({
    id,
    historyRequestId: 1,
    total: 3,
    messages: [
      tmsg('user', 'q1', 'u1', null),
      tmsg('assistant', 'a1', 'a1', 'missing-parent'),
      msg('system', 'durable diagnostic'),
    ],
    projection: {
      valid: false,
      status: 'invalid',
      error: 'dangling_display_parent',
    },
  });
  let ws = WS.getState(id);
  assert.equal(ws.historyView, 'branch');
  assert.equal(ws.historyIntegrityError, '');
  assert.equal(ws.historyRepairState, 'rebuilding');
  const repairRequests = sent.filter((message) => message.type === 'memda-history-reproject');
  assert.equal(repairRequests.length, 1);

  WS.handleHistoryReprojectResult({
    id,
    requestId: 1,
    status: 'failed',
    error: 'dangling_display_parent',
  });
  ws = WS.getState(id);
  assert.deepEqual(Array.from(ws.messages, (message) => message.content), [
    'q1', 'a1', 'durable diagnostic',
  ]);
  assert.equal(ws.historyView, 'audit');
  assert.equal(ws.historyIntegrityError, 'dangling_display_parent');
});

test('projection-only repair push refetches already loaded revalidating Memda history', () => {
  const sent = [];
  const { WS, state } = loadMemdaSession(null, (message) => sent.push(message));
  const id = 'projection-repaired';
  seedSession(state, id);
  WS.handleHistory({
    id,
    historyRequestId: 1,
    total: 1,
    messages: [msg('user', 'durable prompt')],
    projection: {
      valid: true,
      revalidating: true,
      status: 'missing',
      staleReason: 'projection_manifest_missing',
      epoch: 0,
    },
  });

  WS.handleConversationUpdated({
    ctmSessionId: id,
    rowCount: 1,
    projectionEpoch: 1,
    projectionChanged: true,
  });
  const historyRequests = sent.filter((message) => message.type === 'memda-history-request');
  assert.equal(historyRequests.length, 1);
  assert.equal(historyRequests[0].reason, 'conversation-updated');
  assert.equal(historyRequests[0].id, id);
});

test('canonical refresh hydrates the three eager projections and leaves diagnostics lazy', async () => {
  const fetchImpl = (url) => {
    let data;
    if (url.endsWith('/activity')) data = [{ event_type: 'turn_appended', entity_id: 't1' }];
    else if (url.endsWith('/context')) data = [{ id: 'ctx1', token_count: 42 }];
    else if (url.endsWith('/lineage')) data = {
      session: { id: 'chat-canonical' }, parent: { id: 'parent', title: 'Parent' }, children: [{ id: 'child', title: 'Child' }],
    };
    else data = { session: { id: 'chat-canonical' }, turns: [{
      id: 't1', prompt: 'canonical prompt', attempts: [{ id: 'a1', attempt_no: 1, status: 'completed', response: 'canonical answer' }],
    }] };
    return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ data }) });
  };
  const { WS, state } = loadMemdaSession(fetchImpl);
  const id = 'canonical';
  state.sessions.set(id, { id, meta: { type: 'memda', chatSessionId: 'chat-canonical' } });
  const loaded = await WS.refreshCanonicalProjections(id, { render: false });
  const ws = WS.getState(id);
  assert.equal(loaded, true);
  assert.deepEqual(Array.from(ws.activeBranchMessages, (message) => message.content), ['canonical prompt', 'canonical answer']);
  assert.match(ws.activityMessages[0].content, /turn appended/);
  assert.deepEqual(Array.from(ws.contextMessages), []);
  assert.notEqual(ws._canonicalDiagnosticsLoaded, true);
  assert.match(ws.lineageMessages[0].content, /Parent.*Child/s);
});

test('canonical diagnostics hydrate independently when requested', async () => {
  const fetchImpl = (url) => {
    let data = [];
    if (url.endsWith('/context')) data = [{ id: 'ctx1', token_count: 42 }];
    else if (url.endsWith('/context-generations')) data = [{ generation: 2, reason: 'compaction' }];
    return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ data }) });
  };
  const { WS, state } = loadMemdaSession(fetchImpl);
  const id = 'canonical-diagnostics';
  state.sessions.set(id, { id, meta: { type: 'memda', chatSessionId: 'chat-canonical-diagnostics' } });

  assert.equal(await WS._loadCanonicalDiagnosticsForTest(id), true);
  const ws = WS.getState(id);
  assert.equal(ws.contextMessages.length, 0);
  assert.equal(ws.diagnosticContextMessages.length, 2);
  assert.match(ws.diagnosticContextMessages[0].content, /Context generation 2/);
  assert.match(ws.diagnosticContextMessages[1].content, /42 tokens/);
});

test('canonical diagnostics survive history projection rebuilds in their own state', async () => {
  const fetchImpl = (url) => {
    let data = [];
    if (url.endsWith('/context')) data = [{ id: 'ctx1', token_count: 42 }];
    else if (url.endsWith('/context-generations')) data = [{ generation: 3, reason: 'compaction' }];
    return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ data }) });
  };
  const { WS, state } = loadMemdaSession(fetchImpl);
  const id = 'diagnostics-independent';
  state.sessions.set(id, { id, meta: { type: 'memda', chatSessionId: 'chat-diagnostics' } });

  assert.equal(await WS._loadCanonicalDiagnosticsForTest(id), true);
  const ws = WS.getState(id);
  assert.equal(ws.diagnosticContextMessages.length, 2);

  ws.auditMessages = [tmsg('user', 'durable prompt', 'u1', null)];
  WS.rebuildHistoryIntegrity(ws);
  assert.equal(ws.diagnosticContextMessages.length, 2);
  assert.match(ws.diagnosticContextMessages[0].content, /Context generation 3/);
});

test('content generation invalidates stale diagnostic responses and refetches', async () => {
  const pending = [];
  const fetchImpl = (url) => new Promise((resolve) => {
    pending.push({ url, resolve });
  });
  const { WS, state } = loadMemdaSession(fetchImpl);
  const id = 'diagnostics-generation';
  state.sessions.set(id, { id, meta: { type: 'memda', chatSessionId: 'chat-generation' } });

  const staleLoad = WS._loadCanonicalDiagnosticsForTest(id);
  assert.equal(pending.length, 2);
  WS.handleContentGenerationChanged({ id, reason: 'canonical-generation-changed' });
  pending.splice(0, 2).forEach((request) => request.resolve({
    ok: true,
    status: 200,
    json: () => Promise.resolve({ data: request.url.endsWith('/context') ? [{ id: 'stale', token_count: 1 }] : [] }),
  }));
  assert.equal(await staleLoad, false);
  assert.equal(WS.getState(id)._canonicalDiagnosticsLoaded, false);
  assert.equal(WS.getState(id).diagnosticContextMessages.length, 0);

  const freshLoad = WS._loadCanonicalDiagnosticsForTest(id);
  assert.equal(pending.length, 2);
  pending.splice(0, 2).forEach((request) => request.resolve({
    ok: true,
    status: 200,
    json: () => Promise.resolve({ data: request.url.endsWith('/context') ? [{ id: 'fresh', token_count: 84 }] : [] }),
  }));
  assert.equal(await freshLoad, true);
  assert.equal(WS.getState(id)._canonicalDiagnosticsLoaded, true);
  assert.match(WS.getState(id).diagnosticContextMessages[0].content, /84 tokens/);
});

test('an open details drawer automatically revalidates diagnostics after generation change', async () => {
  const pending = [];
  const fetchImpl = (url) => new Promise((resolve) => pending.push({ url, resolve }));
  const { WS, state } = loadMemdaSession(fetchImpl);
  const id = 'diagnostics-open-revalidation';
  state.sessions.set(id, { id, meta: { type: 'memda', chatSessionId: 'chat-open-revalidation' } });
  const ws = WS.getState(id);
  ws.detailsOpen = true;

  const staleLoad = WS._loadCanonicalDiagnosticsForTest(id);
  assert.equal(pending.length, 2);
  WS.handleContentGenerationChanged({ id, reason: 'canonical-generation-changed' });
  assert.equal(pending.length, 4, 'generation invalidation starts the current epoch while the drawer stays open');

  pending.splice(0, 2).forEach((request) => request.resolve({
    ok: true, status: 200, json: () => Promise.resolve({ data: [] }),
  }));
  assert.equal(await staleLoad, false);
  const fresh = pending.splice(0, 2);
  fresh.forEach((request) => request.resolve({
    ok: true,
    status: 200,
    json: () => Promise.resolve({ data: request.url.endsWith('/context') ? [{ id: 'fresh', token_count: 90 }] : [] }),
  }));
  assert.equal(await WS.getState(id)._canonicalDiagnosticsResource.promise, true);
  assert.equal(WS.getState(id)._canonicalDiagnosticsResource.status, 'ready');
  assert.match(WS.getState(id).diagnosticContextMessages[0].content, /90 tokens/);
});

test('canonical diagnostics expose an error state and retry the current epoch', async () => {
  let attempts = 0;
  const fetchImpl = () => {
    attempts += 1;
    if (attempts <= 2) return Promise.reject(new Error('diagnostics offline'));
    return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ data: [] }) });
  };
  const { WS, state } = loadMemdaSession(fetchImpl);
  const id = 'diagnostics-error-retry';
  state.sessions.set(id, { id, meta: { type: 'memda', chatSessionId: 'chat-error-retry' } });

  assert.equal(await WS._loadCanonicalDiagnosticsForTest(id), false);
  assert.equal(WS.getState(id)._canonicalDiagnosticsResource.status, 'error');
  assert.match(WS.getState(id)._canonicalDiagnosticsResource.error, /diagnostics offline/);
  assert.equal(await WS._loadCanonicalDiagnosticsForTest(id, { force: true }), true);
  assert.equal(WS.getState(id)._canonicalDiagnosticsResource.status, 'ready');
});

test('reasoning reducer ignores skill and tool activity until typed provider truth arrives', () => {
  const { WS } = loadMemdaSession();
  const initial = {
    availability: 'enabled', visibility: 'unknown', effort: 'medium', source: 'request_policy',
    evidence: null, reason: null, messageId: null, sectionId: null,
  };
  assert.deepEqual(WSClone(WSReduce(initial, { type: 'skill_loaded' })), initial);
  assert.deepEqual(WSClone(WSReduce(initial, { type: 'tool_call' })), initial);
  const raw = WSReduce(initial, {
    type: 'reasoning_delta', visibility: 'raw', messageId: 'm1', sectionId: 's1', text: 'inspect',
  });
  assert.equal(raw.visibility, 'raw');
  assert.equal(raw.messageId, 'm1');

  function WSReduce(stateValue, event) {
    return WS._reduceReasoningStateForTest(stateValue, event);
  }
  function WSClone(value) {
    return JSON.parse(JSON.stringify(value));
  }
});

test('canonical projection maps every materialized source alias back to the raw history row', async () => {
  const turn = {
    id: 't1', prompt: 'prompt', source_message_id: 'u-primary',
    source_message_ids: ['u-primary', 'u-legacy'],
    attempts: [{
      id: 'a1', status: 'completed', response: 'answer', source_message_id: 'a-primary',
      source_message_ids: ['a-primary', 'a-legacy'],
    }],
  };
  const fetchImpl = (url) => {
    const projection = url.endsWith('/lineage')
      ? { session: { id: 'chat-alias' }, children: [] }
      : (/\/(?:activity|context|context-generations)$/.test(url)
        ? []
        : { session: { id: 'chat-alias' }, turns: [turn] });
    return Promise.resolve({
      ok: true,
      status: 200,
      json: () => Promise.resolve({ data: projection }),
    });
  };
  const { WS, state } = loadMemdaSession(fetchImpl);
  const id = 'alias-session';
  state.sessions.set(id, { id, meta: { type: 'memda', chatSessionId: 'chat-alias' } });
  const initial = [
    tmsg('user', 'prompt', 'u-legacy', null),
    tmsg('assistant', 'answer', 'a-legacy', 'u-legacy'),
  ];
  const initialState = WS.getState(id);
  initialState.auditMessages = initial;
  initialState.messages = initial.slice();
  await WS.refreshCanonicalProjections(id, { render: false });
  const ws = WS.getState(id);
  assert.equal(ws.auditMessages[0].canonicalTurnId, 't1');
  assert.equal(ws.auditMessages[1].canonicalAttemptId, 'a1');
  assert.deepEqual(Array.from(WS.canonicalSourceIds(turn)), ['u-primary', 'u-legacy']);
});

test('history hydration reconstructs the durable parent tree before canonical projection arrives', () => {
  const { WS, state } = loadMemdaSession();
  const id = 's4';
  seedSession(state, id);
  const full = [
    tmsg('user', 'q1', 'A', null),
    tmsg('assistant', 'a1', 'B', 'A'),
    tmsg('user', 'q2', 'C', 'B'),
    tmsg('assistant', 'a2', 'D', 'C'),
  ];
  const ws = populate(WS, id, full, 1);
  assert.deepEqual(Array.from(ws.messages, (message) => message.content), ['q1', 'a1', 'q2', 'a2']);
  assert.ok(ws._branchTree && ws._branchTree.nodes.C,
    'production hydration reconstructs the same-session branch tree');
});

test('head pinned to a user prompt still shows its assistant response (no collapse to only-the-prompt)', () => {
  // Regression repro: an edit-resend (or a brain-persisted head) leaves headUuid
  // pointing at the PROMPT node. activePathFromHead walks UP only, so the prompt's
  // assistant response (a child) was excluded -> the thread collapsed to end at the
  // prompt. The projection must follow a user head DOWN to its newest leaf.
  const { WS, state } = loadMemdaSession();
  const id = 'collapse';
  seedSession(state, id);
  const msgs = [
    tmsg('assistant', 'a-before', 'A', null), // root-level assistant
    tmsg('user', 'the prompt', 'P', 'A'),     // the edited prompt (child of A)
    tmsg('assistant', 'the response', 'R', 'P'), // its response (child of P)
  ];
  const ws0 = WS.getState(id);
  ws0.headUuid = 'P'; // persisted head points at the PROMPT, not its leaf
  WS.handleHistory({ id, historyRequestId: 1, messages: msgs });
  const ws = WS.getState(id);
  assert.equal(ws.messages.length, 3, 'assistant response must not be dropped');
  assert.equal(ws.messages[ws.messages.length - 1].uuid, 'R', 'view reaches the response, not the prompt');
});

test('a STALE assistant head (no freeze) advances to its later turn — the stale-head regression', () => {
  // Regression repro: the persisted head pinned to an assistant message while a NEW turn
  // (a follow-up prompt + its response) was appended as children. With no delete-freeze the
  // head must advance to the newest leaf so the new turn shows, not collapse at the
  // assistant message. The prompt/response text below is a synthetic fixture.
  const { WS, state } = loadMemdaSession();
  const id = 'stale-head';
  seedSession(state, id);
  const msgs = [
    tmsg('assistant', "I'll investigate.", 'A', null), // the persisted (stale) head
    tmsg('user', 'a follow-up', 'P', 'A'),             // new turn appended after it
    tmsg('assistant', 'on it', 'R', 'P'),              // its response
  ];
  const ws0 = WS.getState(id);
  ws0.headUuid = 'A'; // assistant head, NOT frozen (no delete happened)
  WS.handleHistory({ id, historyRequestId: 1, messages: msgs });
  const ws = WS.getState(id);
  assert.equal(ws.messages.length, 3, 'the later follow-up turn is not dropped');
  assert.equal(ws.messages[ws.messages.length - 1].uuid, 'R', 'view reaches the new response');
});

test('out-of-order good snapshot is still dropped (existing requestId guard intact)', () => {
  const { WS, state, deliverHistory } = loadMemdaSession();
  const id = 's6';
  seedSession(state, id);
  let ws = populate(WS, id, [msg('user', 'q1'), msg('assistant', 'a1'), msg('user', 'q2'), msg('assistant', 'a2')], 5);
  ws.historyRequestId = 5;

  deliverHistory({ id, historyRequestId: 3, messages: [
    msg('user', 'q1'), msg('assistant', 'a1'), msg('user', 'q2'),
    msg('assistant', 'a2'), msg('user', 'q3'), msg('assistant', 'a3'),
  ] });
  ws = WS.getState(id);
  assert.equal(ws.messages.length, 4, 'older requestId dropped regardless of completeness');
});

test('active prompt survives a stale history replace and keeps live activity ownership', () => {
  const { WS, state } = loadMemdaSession();
  const id = 'active-prompt-history-race';
  seedSession(state, id);
  populate(WS, id, [
    tmsg('user', 'older prompt', 'u1', null),
    tmsg('assistant', 'older answer', 'a1', 'u1'),
  ], 1);

  const ws = WS.getState(id);
  WS.upsertUserMessageById(ws, {
    uuid: 'umsg-current',
    content: '/compact',
    timestamp: '2026-07-12T21:50:28.173Z',
  });
  ws.isGenerating = true;
  ws._currentAssistant = {
    role: 'assistant',
    toolCalls: [{ name: 'think', status: 'working', summary: 'Memda is thinking' }],
  };

  // This response was requested before the optimistic prompt was submitted. It
  // is not a durable regression (the server total still equals the prior high
  // watermark), so the generic count guard cannot identify the race.
  WS.handleHistory({
    id,
    historyRequestId: 2,
    total: 2,
    messages: [
      tmsg('user', 'older prompt', 'u1', null),
      tmsg('assistant', 'older answer', 'a1', 'u1'),
    ],
  });

  assert.deepEqual(
    Array.from(WS.getState(id).messages, (message) => message.uuid),
    ['u1', 'a1', 'umsg-current'],
    'the active user prompt remains the owner of subsequent live activity',
  );
  assert.equal(WS.getState(id).messages.at(-1).content, '/compact');
  assert.equal(WS.getState(id).isGenerating, true);
});

test('active prompt survives an older-page prepend while the turn is running', () => {
  const { WS, state } = loadMemdaSession();
  const id = 'active-prompt-prepend-race';
  seedSession(state, id);
  WS.handleHistory({
    id,
    historyRequestId: 1,
    total: 4,
    hasMore: true,
    olderCursor: 'before-u2',
    messages: [
      tmsg('user', 'settled prompt', 'u2', 'a1'),
      tmsg('assistant', 'settled answer', 'a2', 'u2'),
    ],
    projection: { valid: true, status: 'valid', epoch: 3 },
  });

  const ws = WS.getState(id);
  WS.upsertUserMessageById(ws, {
    uuid: 'umsg-live',
    content: 'live prompt',
    timestamp: '2026-07-12T21:50:28.173Z',
  });
  ws.isGenerating = true;
  ws._currentAssistant = {
    role: 'assistant',
    toolCalls: [{ name: 'think', status: 'working', summary: 'Memda is thinking' }],
  };

  WS.handleHistory({
    id,
    historyRequestId: 1,
    mode: 'prepend',
    total: 4,
    hasMore: false,
    messages: [
      tmsg('user', 'oldest prompt', 'u1', null),
      tmsg('assistant', 'oldest answer', 'a1', 'u1'),
    ],
    projection: { valid: true, status: 'valid', epoch: 3 },
  });

  const after = WS.getState(id);
  assert.deepEqual(Array.from(after.messages, (message) => message.uuid), [
    'u1', 'a1', 'u2', 'a2', 'umsg-live',
  ]);
  assert.equal(after._durableHistoryRows.length, 4, 'the optimistic row is not mislabeled as durable');
  assert.equal(after.isGenerating, true);
});

test('active prompt is not duplicated when refreshed history already contains it', () => {
  const { WS, state } = loadMemdaSession();
  const id = 'active-prompt-history-caught-up';
  seedSession(state, id);
  populate(WS, id, [
    tmsg('user', 'older prompt', 'u1', null),
    tmsg('assistant', 'older answer', 'a1', 'u1'),
  ], 1);

  const ws = WS.getState(id);
  WS.upsertUserMessageById(ws, {
    uuid: 'umsg-current',
    content: '/compact',
    timestamp: '2026-07-12T21:50:28.173Z',
  });
  ws.isGenerating = true;
  ws._currentAssistant = {
    role: 'assistant',
    toolCalls: [{ name: 'think', status: 'working', summary: 'Memda is thinking' }],
  };

  WS.handleHistory({
    id,
    historyRequestId: 2,
    total: 3,
    messages: [
      tmsg('user', 'older prompt', 'u1', null),
      tmsg('assistant', 'older answer', 'a1', 'u1'),
      tmsg('user', '/compact', 'umsg-current', 'a1'),
    ],
  });

  const current = WS.getState(id).messages.filter((message) => message.uuid === 'umsg-current');
  assert.equal(current.length, 1, 'the durable copy replaces rather than duplicates the optimistic prompt');
  assert.equal(current[0].parentUuid, 'a1', 'the durable parent edge wins');
});

test('completed live activity preserves typed reasoning segments for durable parity', () => {
  const { WS } = loadMemdaSession();
  const activity = WS._completedLiveActivityMessageForTest({
    toolCalls: [],
    segments: [
      {
        kind: 'reasoning',
        text: 'Inspect the contract.',
        availability: 'enabled',
        visibility: 'raw',
        messageId: 'assistant-1',
        sectionId: 'reasoning-1',
      },
      {
        kind: 'reasoning_state',
        text: '',
        availability: 'enabled',
        visibility: 'redacted',
        evidence: 'provider_block',
        messageId: 'assistant-1',
        sectionId: 'reasoning-2',
      },
    ],
  }, '2026-08-09T00:00:00.000Z', 'user-1');

  const summary = JSON.parse(JSON.stringify(activity.metadata.turnSegments.map((segment) => ({
    kind: segment.kind,
    visibility: segment.visibility,
    messageId: segment.messageId,
    sectionId: segment.sectionId,
  }))));
  assert.deepEqual(summary, [
    { kind: 'reasoning', visibility: 'raw', messageId: 'assistant-1', sectionId: 'reasoning-1' },
    { kind: 'reasoning_state', visibility: 'redacted', messageId: 'assistant-1', sectionId: 'reasoning-2' },
  ]);
  assert.equal(activity.metadata.ownerMessageUuid, 'user-1');
});

test('reasoning parity diagnostics compare only typed categories and never reasoning text', () => {
  const sent = [];
  const { WS, state } = loadMemdaSession(null, (message) => sent.push(message));
  const id = 'reasoning-parity';
  seedSession(state, id);
  const ws = WS.getState(id);
  ws._reasoningParityExpectation = {
    assistantUuid: 'assistant-1',
    signature: ['reasoning:enabled:raw', 'reasoning_state:enabled:redacted'],
  };
  const matches = WS._compareReasoningParityForTest(id, ws, [
    { role: 'user', uuid: 'user-1', content: 'inspect' },
    {
      role: 'system', liveActivity: true, content: 'Memda activity log for this prompt.',
      metadata: {
        completed: true,
        turnSegments: [{ kind: 'reasoning', visibility: 'summary', availability: 'enabled', text: 'secret text' }],
      },
    },
    { role: 'assistant', uuid: 'assistant-1', content: 'done' },
  ]);

  assert.equal(matches, false);
  assert.equal(ws._reasoningParityMismatchCount, 1);
  assert.ok(ws._reasoningParityExpectation, 'a lagging durable projection remains pending for reconciliation');
  assert.equal(sent.length, 1);
  assert.equal(sent[0].event, 'reasoning-parity');
  assert.equal(JSON.stringify(sent[0]).includes('secret text'), false);
});

test('lagging durable history keeps witnessed reasoning until parity catches up', () => {
  const { WS, state } = loadMemdaSession();
  const id = 'reasoning-parity-reconcile';
  seedSession(state, id);
  const ws = WS.getState(id);
  ws._reasoningParityExpectation = {
    assistantUuid: 'assistant-1',
    signature: ['reasoning:enabled:raw'],
    activity: {
      role: 'system',
      liveActivity: true,
      content: 'Memda activity log for this prompt.',
      metadata: {
        completed: true,
        turnSegments: [{
          kind: 'reasoning', visibility: 'raw', availability: 'enabled',
          messageId: 'assistant-1', sectionId: 'reasoning-1', text: 'private live reasoning',
        }],
      },
    },
  };
  const durable = [
    { role: 'user', uuid: 'user-1', content: 'inspect' },
    {
      role: 'system', liveActivity: true, content: 'Memda activity log for this prompt.',
      metadata: { completed: true, turnSegments: [] },
    },
    { role: 'assistant', uuid: 'assistant-1', content: 'done' },
  ];

  assert.equal(WS._compareReasoningParityForTest(id, ws, durable), false);
  const reconciled = WS._preserveReasoningParityForTest(ws, durable);
  const activity = reconciled.find((message) => message && message.liveActivity);
  assert.deepEqual(
    JSON.parse(JSON.stringify(activity.metadata.turnSegments.map((segment) => segment.visibility))),
    ['raw'],
  );
  assert.equal(activity.metadata.turnSegments[0].text, 'private live reasoning');
  assert.deepEqual(durable[1].metadata.turnSegments, [], 'the authoritative payload is not mutated');

  const caughtUp = [durable[0], activity, durable[2]];
  assert.equal(WS._compareReasoningParityForTest(id, ws, caughtUp), true);
  assert.equal(ws._reasoningParityExpectation, null);
});

// --- Server defense-in-depth: chooseAuthoritativeMemdaHistory ---------------

test('chooseAuthoritativeMemdaHistory prefers a strictly-longer fresh cache', () => {
  const direct = [{ role: 'user' }]; // partial disk read
  const cached = [{ role: 'user' }, { role: 'assistant' }, { role: 'user' }];
  const choice = chooseAuthoritativeMemdaHistory(direct, cached);
  assert.equal(choice.history.length, 3, 'longer cached snapshot wins');
  assert.equal(choice.persist, false, 'short read is NOT persisted (no cache poisoning)');
  assert.equal(choice.regressed, true);
});

test('chooseAuthoritativeMemdaHistory keeps the disk read when it is equal or longer', () => {
  const direct = [{ role: 'user' }, { role: 'assistant' }];
  const cachedShorter = [{ role: 'user' }];
  let choice = chooseAuthoritativeMemdaHistory(direct, cachedShorter);
  assert.equal(choice.history.length, 2);
  assert.equal(choice.persist, true);
  assert.equal(choice.regressed, false);

  // No prior cache at all -> use direct, persist when non-empty.
  choice = chooseAuthoritativeMemdaHistory(direct, null);
  assert.equal(choice.history.length, 2);
  assert.equal(choice.persist, true);

  // Empty disk read with no cache -> nothing to persist.
  choice = chooseAuthoritativeMemdaHistory([], null);
  assert.equal(choice.history.length, 0);
  assert.equal(choice.persist, false);
});

test("uuid-less durable page replaces stale branch before canonical fallback can win", async () => {
  const fetchImpl = (url) => {
    const data = url.endsWith("/activity") || url.endsWith("/lineage")
      ? []
      : { session: { id: "chat-lagging" }, turns: [{
        id: "stale-turn", prompt: "stale canonical prompt", source_message_id: "stale-prompt",
        attempts: [{ id: "stale-attempt", status: "completed", response: "stale canonical answer", source_message_id: "stale-answer" }],
      }] };
    return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ data }) });
  };
  const { WS, state } = loadMemdaSession(fetchImpl);
  const id = "uuid-less-v2-page";
  state.sessions.set(id, { id, meta: { type: "memda", chatSessionId: "chat-lagging" } });
  const ws = WS.getState(id);
  const durablePage = [
    { role: "user", content: "durable v2 prompt", stableKey: "prompt-1", historyRowUuid: "row-1" },
    { role: "assistant", content: "durable v2 answer", stableKey: "answer-1", historyRowUuid: "row-2" },
  ];
  ws.messages = durablePage.slice();
  ws.auditMessages = durablePage.slice();
  ws.activeBranchMessages = [
    { role: "user", content: "stale active prompt", uuid: "stale-prompt" },
    { role: "assistant", content: "stale active answer", uuid: "stale-answer" },
  ];
  ws.historyView = "branch";

  WS.applyTreeProjection(ws);
  assert.deepEqual(Array.from(ws.activeBranchMessages, (message) => message.content), [
    "durable v2 prompt", "durable v2 answer",
  ]);
  assert.deepEqual(Array.from(ws.messages, (message) => message.content), [
    "durable v2 prompt", "durable v2 answer",
  ]);

  await WS.refreshCanonicalProjections(id, { render: false });
  assert.deepEqual(Array.from(ws.activeBranchMessages, (message) => message.content), [
    "durable v2 prompt", "durable v2 answer",
  ], "stale canonical history must not replace the durable branch");
  assert.deepEqual(Array.from(ws.messages, (message) => message.content), [
    "durable v2 prompt", "durable v2 answer",
  ]);
});

test('Memda session header no longer builds the details button or the prompt-count badge', () => {
  const code = fs.readFileSync(path.join(__dirname, '../public/js/memda-session.js'), 'utf8');
  assert.doesNotMatch(code, /memda-session-details-button/, 'the "i" session-details header button was removed');
  assert.doesNotMatch(code, /memda-msg-badge-/, 'the prompt-count header badge was removed');
  // The prompt-nav prev/next buttons and the Expand/Collapse toggle remain.
  assert.match(code, /memda-prompt-nav-/);
  assert.match(code, /memda-response-toggle/);
});

// The causal regression: a live turn's opener is a LIFECYCLE notification, and admission decides
// whether the client ever learns the turn started. This drives the real production sender
// (lib/ws-send-admission.wsSend) with a socket already above the 1 MiB stream high water (below
// the 8 MiB hard ceiling) and feeds whatever wsSend actually emitted to the ACTUAL VM handlers, in
// production order — the durable-user transcript-start first (lib/memda/turn.js appends and
// notifies before the optional echo), then the interactive `memda-user` echo, then progress once
// the socket has drained. The admitted empty history replace (this fixture's own admitted wrapper,
// see loadMemdaSession above) must then leave the open turn generating with its live assistant/tool
// DTO intact — the client's real open-turn preservation, never a hand-set flag.
// Limits, stated honestly: fake socket, no DOM (so handleProgress stops at its render gate, and the
// assistant DTO below stands in for the live activity surface the browser fixture renders), and a
// synthetic admitted history page. Not a real socket, provider, platform or browser proof.
test('a lifecycle transcript-start admitted above stream high water preserves the live turn and its tools across an admitted empty history replace', () => {
  const { WS, state } = loadMemdaSession();
  const id = 'memda-lifecycle-opener';
  seedSession(state, id);
  state.activeTab = id; // the incident's surface: an open, visible turn

  const live = WS.getState(id);
  live.messages = [msg('user', 'q1'), msg('assistant', 'a1', 'assistant-row')];
  live.messageCount = 2;
  const liveAssistant = {
    role: 'assistant',
    toolCalls: [{ id: 'tool-1', name: 'read_file', status: 'working', summary: 'Reading turn.js' }],
  };
  live._currentAssistant = liveAssistant;
  assert.equal(live.isGenerating, false, 'the fixture never sets generating by hand — only a delivered notification may raise it');

  // A socket that dispatches every emitted frame to the actual VM handler for its type, so an
  // admission drop is observable as "the handler never ran" rather than a silent no-op.
  const socket = {
    readyState: 1,
    bufferedAmount: 1.5 * 1024 * 1024, // above 1 MiB stream high water, below the 8 MiB hard ceiling
    sent: [],
    send(encoded) {
      this.sent.push(encoded);
      const parsed = JSON.parse(encoded);
      if (parsed.type === 'memda-transcript-append') WS.handleTranscriptAppend(parsed);
      else if (parsed.type === 'memda-user') WS.handleUser(parsed);
      else if (parsed.type === 'memda-progress') WS.handleProgress(parsed);
    },
  };

  // Production order: the durable-user transcript-start notification, then the optional echo.
  const opener = JSON.stringify({
    type: 'memda-transcript-append',
    id,
    sessionId: id,
    recordType: 'user',
    partType: '',
  });
  assert.equal(wsSend(socket, opener, { channel: 'memda-transcript-append', sessionId: id }),
    ADMISSION_RESULTS.SENT, 'the turn opener is a control notification, not a replaceable stream sample');
  assert.equal(wsSend(socket, JSON.stringify({
    type: 'memda-user',
    id,
    content: 'q2',
    timestamp: Date.now(),
    messageUuid: 'umsg-2',
  }), { channel: 'memda-user', sessionId: id }), ADMISSION_RESULTS.SENT);

  socket.bufferedAmount = 0; // the client drained
  assert.equal(wsSend(socket, JSON.stringify({ type: 'memda-progress', id, event: { type: 'thinking', seq: 1 } }),
    { channel: 'memda-progress', sessionId: id }), ADMISSION_RESULTS.SENT);

  const mid = WS.getState(id);
  assert.equal(mid.isGenerating, true, 'the delivered opener raised generating — the echo and progress never do');
  assert.equal(mid._currentAssistant, liveAssistant, 'the live assistant DTO is the turn\'s own object');

  // An ACCEPTED empty history page (the fixture's admitted wrapper owns the operation and ticket).
  WS.handleHistory({ id, historyRequestId: 1, messages: [], total: 0 });

  const after = WS.getState(id);
  assert.equal(after.isGenerating, true, 'the open turn survives the admitted empty replace');
  assert.equal(after._currentAssistant, liveAssistant, 'the live assistant DTO is preserved, not rebuilt or dropped');
  assert.deepEqual(Array.from(after._currentAssistant.toolCalls, (tool) => tool.name), ['read_file'],
    'the live tool call is not discarded by the admitted empty replace');
  assert.ok(Array.from(after.messages).some((message) => message && message.role === 'user' && String(message.content) === 'q2'),
    'the echoed live prompt is still on the surface');
});

// ---------------------------------------------------------------------------
// A mid-turn `replace` page serves the open turn's prompt under the v2 store's
// turn id, while the client's captured open prompt still carries the client-minted
// `umsg-…` id. `mergeCapturedOpenTurn` deduped on `uuid || id` alone, so the captured copy
// was re-appended as a SECOND prompt row — the release-mode failure "a mid-turn history
// re-request after a socket reconnect keeps one prompt and one live activity card" (the open
// turn's live activity stayed on the durable twin,
// leaving an orphan "No response recorded" row beside it).
// ---------------------------------------------------------------------------

const OPEN_PROMPT_TEXT = 'Run tools and keep the open context';
const OPEN_PROMPT_TS = 1780000001234;
const OPEN_PROMPT_UMSG = 'umsg-00000000-0000-4000-8000-000000000217';
const OPEN_PROMPT_TURN_ID = '217a217a217a217a217a217a217a217a217a217a217a217a217a217a217a217a';

// The durable page for the session, as `memda-history-serve.js` shapes it: the open prompt's
// row is served under the store's turn id (its `uuid`, `historyRowUuid` and `turnId`), plus the
// turn's own settled assistant row. The served `timestamp` is the store's ISO-8601 string (the
// release-mode DOM shows `2020-01-01T00:00:00.000Z`), NOT the epoch-ms number the client stamps
// on its optimistic row — the two clocks are the same instant, 90 ms apart.
function openTurnPage() {
  return [
    {
      role: 'user', content: OPEN_PROMPT_TEXT, uuid: OPEN_PROMPT_TURN_ID,
      historyRowUuid: OPEN_PROMPT_TURN_ID, turnId: OPEN_PROMPT_TURN_ID,
      timestamp: new Date(OPEN_PROMPT_TS).toISOString(), historyIndex: 0, messageIndex: 0,
    },
    {
      role: 'assistant', content: 'Here is the final answer.', uuid: 'assistant-1',
      historyRowUuid: 'assistant-1', timestamp: OPEN_PROMPT_TS + 1, historyIndex: 1, messageIndex: 1,
    },
  ];
}

// The client's state right after the submit: the optimistic row (client-minted id + the server
// echo's timestamp) and the open turn's live activity.
function seedOpenTurn(WS, state, id) {
  seedSession(state, id);
  WS.handleHistory({ id, historyRequestId: 1, messages: [], total: 0 });
  const ws = WS.getState(id);
  ws.messages = [{ role: 'user', content: OPEN_PROMPT_TEXT, uuid: OPEN_PROMPT_UMSG, timestamp: OPEN_PROMPT_TS }];
  ws.auditMessages = ws.messages.slice();
  ws._openTurnPromptUuid = OPEN_PROMPT_UMSG;
  ws.isGenerating = true;
  ws._currentAssistant = { toolCalls: [{ id: 'shell-1', name: 'run_shell', status: 'done' }], segments: [] };
  ws._durableHistoryWatermark = 0;
}

function promptTurnCount(WS, id) {
  return WS._groupMemdaMessagesIntoTurnsForTest(WS.getState(id).messages)
    .filter((turn) => turn.prompt).length;
}

test('a mid-turn replace whose page carries the prompt under its turn id keeps ONE prompt row', () => {
  const { WS, state } = loadMemdaSession();
  const id = 'wp217-dup';
  seedOpenTurn(WS, state, id);

  // The client's own attach, mid-turn: the page is authoritative and already holds the prompt.
  WS.handleHistory({ id, historyRequestId: 2, messages: openTurnPage(), total: 2 });
  assert.equal(promptTurnCount(WS, id), 1, 'the durable page row IS the open prompt — no second prompt turn');

  // The socket reconnects and the tab re-requests its history while the turn still runs.
  WS.getState(id).isGenerating = true;
  WS.handleHistory({ id, historyRequestId: 3, messages: openTurnPage(), total: 2 });
  assert.equal(promptTurnCount(WS, id), 1, 'the reconnect re-request keeps one prompt row');
  assert.equal(WS.getState(id).messages.filter((m) => m && m.role === 'user').length, 1,
    'exactly one user row — the captured optimistic copy is not re-appended');
  assert.equal(WS.getState(id).isGenerating, true, 'the open turn is still generating');
});

test('an open prompt the page does NOT carry is still re-attached (text alone never proves sameness)', () => {
  const { WS, state } = loadMemdaSession();
  const id = 'wp217-guard';
  seedOpenTurn(WS, state, id);

  // The page lags: no row for the open prompt, and its newest prompt merely shares the text
  // (a different, earlier submit — its own timestamp).
  WS.handleHistory({ id, historyRequestId: 2, messages: [
    {
      role: 'user', content: OPEN_PROMPT_TEXT, uuid: 'older-row', historyRowUuid: 'older-row',
      timestamp: OPEN_PROMPT_TS - 60000, historyIndex: 0, messageIndex: 0,
    },
    {
      role: 'assistant', content: 'previous answer', uuid: 'older-answer',
      historyRowUuid: 'older-answer', timestamp: OPEN_PROMPT_TS - 59000, historyIndex: 1, messageIndex: 1,
    },
  ], total: 2 });
  assert.equal(promptTurnCount(WS, id), 2,
    'the open prompt is re-attached, not collapsed into an older prompt that shares its text');
});

test('two clock-less prompts sharing text are NOT collapsed — a missing clock proves nothing', () => {
  const { WS, state } = loadMemdaSession();
  const id = 'wp217-no-clock';
  seedOpenTurn(WS, state, id);
  // Strip the clock from the captured open prompt: with NEITHER side carrying a timestamp, text
  // alone must never prove sameness (the two rows carry different ids).
  const ws = WS.getState(id);
  ws.messages = [{ role: 'user', content: OPEN_PROMPT_TEXT, uuid: OPEN_PROMPT_UMSG }];
  ws.auditMessages = ws.messages.slice();

  WS.handleHistory({ id, historyRequestId: 2, messages: [
    {
      role: 'user', content: OPEN_PROMPT_TEXT, uuid: 'clockless-row',
      historyRowUuid: 'clockless-row', historyIndex: 0, messageIndex: 0,
    },
    {
      role: 'assistant', content: 'an answer', uuid: 'clockless-answer',
      historyRowUuid: 'clockless-answer', historyIndex: 1, messageIndex: 1,
    },
  ], total: 2 });
  assert.equal(promptTurnCount(WS, id), 2,
    'both sides clock-less with different ids: the captured prompt is re-attached, never collapsed on text');
});

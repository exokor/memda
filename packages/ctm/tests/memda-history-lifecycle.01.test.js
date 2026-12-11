'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
function loadClient(options = {}) {
  const registryCode = fs.readFileSync(path.join(__dirname, '../public/js/memda-history-request-registry.js'), 'utf8');
  const controllerCode = fs.readFileSync(path.join(__dirname, '../public/js/memda-history-operation-controller.js'), 'utf8');
  const runtimeHelpersCode = fs.readFileSync(path.join(__dirname, '../public/js/memda-session-runtime-helpers.js'), 'utf8');
  const code = fs.readFileSync(path.join(__dirname, '../public/js/memda-session.js'), 'utf8');
  const state = { sessions: new Map(), activeTab: null };
  const sent = [];
  const sandbox = {
    window: {
      localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
      addEventListener() {},
      CTM_MEMDA_HISTORY_HTTP_FALLBACK: options.httpFallback === true,
    },
    document: { visibilityState: 'visible', addEventListener() {}, getElementById() { return null; } },
    navigator: { clipboard: {}, platform: 'MacIntel' },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    setTimeout: options.setTimeout || (() => 0),
    clearTimeout: options.clearTimeout || (() => {}),
    setInterval: () => 0,
    clearInterval() {},
    requestAnimationFrame: () => 0,
    cancelAnimationFrame() {},
    fetch: options.fetch || (() => Promise.resolve({ ok: true, json: () => Promise.resolve({}) })),
    send: (message) => { sent.push(message); return true; },
    state,
    escHtml: (value) => value,
    DOMPurify: { sanitize: (value) => value },
    console,
  };
  sandbox.globalThis = sandbox;
  sandbox.self = sandbox;
  vm.runInNewContext(registryCode, sandbox);
  vm.runInNewContext(controllerCode, sandbox);
  vm.runInNewContext(runtimeHelpersCode, sandbox);
  vm.runInNewContext(code, sandbox);
  return { api: sandbox.window.MemdaSession, state, window: sandbox.window, sent };
}
function envelope(overrides = {}) {
  return {
    sessionId: 'session-1',
    historyRequestId: 1,
    request: { mode: 'replace', requestedCursor: null },
    timeline: { identity: 'timeline-1', generation: 1, freshness: 'durable' },
    coverage: {
      level: 'tail', authoritative: true, complete: false, generation: 1,
      lowerBound: null, upperBound: null, olderCursor: 'older-1', newerCursor: null, gaps: [],
    },
    items: [],
    result: { status: 'ok', source: 'rows', reason: '' },
    ...overrides,
  };
}
test('unobserved metadata is not an empty conversation', () => {
  const { api } = loadClient();
  const history = api._createHistoryLifecycleForTest('session-1');
  assert.equal(api._deriveHistoryPresentationForTest(history).mode, 'unobserved');
  assert.equal(history.coverage.level, 'unobserved');
});
test('only complete authoritative coverage with no cursors or gaps is empty', () => {
  const { api } = loadClient();
  const history = api._createHistoryLifecycleForTest('session-1');
  api._beginHistoryLifecycleRequestForTest(history, {
    requestId: 1, mode: 'replace', cursor: null, requestedGeneration: 0,
  });
  const result = api._applyHistoryLifecycleEnvelopeForTest(history, envelope({
    coverage: {
      level: 'complete', authoritative: true, complete: true, generation: 1,
      lowerBound: null, upperBound: null, olderCursor: null, newerCursor: null, gaps: [],
    },
  }));
  assert.equal(result.applied, true);
  assert.equal(api._deriveHistoryPresentationForTest(history).mode, 'empty');
});
test('an empty page with a remaining cursor is incomplete, not empty', () => {
  const { api } = loadClient();
  const history = api._createHistoryLifecycleForTest('session-1');
  api._beginHistoryLifecycleRequestForTest(history, {
    requestId: 1, mode: 'replace', cursor: null, requestedGeneration: 0,
  });
  api._applyHistoryLifecycleEnvelopeForTest(history, envelope());
  assert.equal(api._deriveHistoryPresentationForTest(history).mode, 'unobserved');
  assert.equal(history.coverage.level, 'tail');
});
test('cached rows remain visible when refresh fails', () => {
  const { api } = loadClient();
  const history = api._createHistoryLifecycleForTest('session-1');
  history.canonical.itemsById['row-1'] = { id: 'row-1', content: 'known' };
  history.canonical.orderedIds.push('row-1');
  api._beginHistoryLifecycleRequestForTest(history, {
    requestId: 2, mode: 'replace', cursor: null, requestedGeneration: 1,
  });
  api._applyHistoryLifecycleEnvelopeForTest(history, envelope({
    historyRequestId: 2,
    items: [],
    result: { status: 'unavailable', source: 'rows', reason: 'timeout' },
    coverage: {
      level: 'gapped', authoritative: false, complete: false, generation: 1,
      lowerBound: null, upperBound: null, olderCursor: null, newerCursor: null, gaps: [{ reason: 'timeout' }],
    },
  }));
  const view = api._deriveHistoryPresentationForTest(history);
  assert.equal(view.mode, 'content');
  assert.equal(view.stale, true);
  assert.deepEqual(Array.from(history.canonical.orderedIds), ['row-1']);
});
// The
// sibling of the case above with no evidence — a catching-up page merges as content and its
// coverage is 'tail', not 'gapped'.
test('cached rows remain visible and coverage is a tail while catching up with no evidence', () => {
  const { api } = loadClient();
  const history = api._createHistoryLifecycleForTest('session-1');
  history.canonical.itemsById['row-1'] = { id: 'row-1', content: 'known' };
  history.canonical.orderedIds.push('row-1');
  api._beginHistoryLifecycleRequestForTest(history, {
    requestId: 2, mode: 'replace', cursor: null, requestedGeneration: 1,
  });
  api._applyHistoryLifecycleEnvelopeForTest(history, envelope({
    historyRequestId: 2,
    items: [],
    result: { status: 'degraded', source: 'rows', reason: 'rows_behind', transient: true },
    coverage: {
      level: 'tail', authoritative: false, complete: false, generation: 1,
      lowerBound: null, upperBound: null, olderCursor: null, newerCursor: null, gaps: [],
      catchingUp: true, lag: { bytes: 4096, seconds: 3 },
    },
  }));
  const view = api._deriveHistoryPresentationForTest(history);
  assert.equal(view.mode, 'content');
  assert.equal(history.coverage.level, 'tail');
  assert.deepEqual(history.coverage.gaps, []);
  assert.deepEqual(Array.from(history.canonical.orderedIds), ['row-1']);
});
test('a partial higher-generation page atomically replaces the older projection', () => {
  const { api } = loadClient();
  const history = api._createHistoryLifecycleForTest('session-1');
  history.key.timelineIdentity = 'timeline-1';
  history.canonical.itemsById['generation-1-row'] = {
    id: 'generation-1-row', historyIndex: 1, content: 'old',
  };
  history.canonical.orderedIds.push('generation-1-row');
  history.coverage = {
    level: 'tail', authoritative: true, complete: false, generation: 1,
    orderingGeneration: 1, lowerBound: null, upperBound: null,
    olderCursor: 'older-1', newerCursor: null, gaps: [],
  };
  api._beginHistoryLifecycleRequestForTest(history, {
    requestId: 1, mode: 'replace', cursor: null,
    requestedGeneration: 1, requestedOrderingGeneration: 1,
  });

  const result = api._applyHistoryLifecycleEnvelopeForTest(history, envelope({
    historyRequestId: 1,
    timeline: { identity: 'timeline-1', generation: 2, freshness: 'durable' },
    coverage: {
      level: 'tail', authoritative: true, complete: false, generation: 2,
      orderingGeneration: 2, lowerBound: null, upperBound: null,
      olderCursor: 'older-2', newerCursor: null, gaps: [],
    },
    items: [{ id: 'generation-2-row', historyIndex: 2, content: 'new' }],
  }));

  assert.equal(result.applied, true);
  assert.deepEqual(Array.from(history.canonical.orderedIds), ['generation-2-row']);
  assert.equal(history.canonical.itemsById['generation-1-row'], undefined);
  assert.equal(history.coverage.generation, 2);
  // Presentation truth: freshness
  // reflects the server's OWN `coverage.catchingUp` flag, not a generation-bump
  // heuristic — this replace page doesn't claim catchingUp, so it settles as durable.
  assert.equal(history.freshness.state, 'durable');
});
test('a stale request cannot mutate canonical history', () => {
  const { api } = loadClient();
  const history = api._createHistoryLifecycleForTest('session-1');
  api._beginHistoryLifecycleRequestForTest(history, {
    requestId: 2, mode: 'replace', cursor: null, requestedGeneration: 1,
  });
  const result = api._applyHistoryLifecycleEnvelopeForTest(history, envelope({
    historyRequestId: 1,
    items: [{ id: 'stale', content: 'stale' }],
  }));
  assert.equal(result.applied, false);
  assert.equal(result.reason, 'request_unknown');
  assert.deepEqual(Array.from(history.canonical.orderedIds), []);
});
test('an unowned response cannot mutate history or supersede the active request', () => {
  const { api } = loadClient();
  const history = api._createHistoryLifecycleForTest('session-1');
  api._beginHistoryLifecycleRequestForTest(history, {
    requestId: 2, mode: 'replace', cursor: null, requestedGeneration: 1,
  });
  const result = api._applyHistoryLifecycleEnvelopeForTest(history, envelope({
    historyRequestId: 0,
    items: [{ id: 'unowned', content: 'must not apply' }],
  }));
  assert.equal(result.applied, false);
  assert.equal(result.reason, 'request_id_missing');
  assert.equal(api._historyOperationForTest(history, 2).status, 'pending');
  assert.equal(api._historyOperationForTest(history, 0), null);
  assert.deepEqual(Array.from(history.canonical.orderedIds), []);
});
test('independent older and newer request lanes remain concurrently owned', () => {
  const { api } = loadClient();
  const history = api._createHistoryLifecycleForTest('session-1');
  api._beginHistoryLifecycleRequestForTest(history, {
    requestId: 2, mode: 'prepend', cursor: 'older-2', requestedGeneration: 1,
  });
  api._beginHistoryLifecycleRequestForTest(history, {
    requestId: 3, mode: 'newer', cursor: 'newer-2', requestedGeneration: 1,
  });

  assert.equal(api._historyOperationForTest(history, 2).status, 'pending');
  assert.equal(api._historyOperationForTest(history, 3).status, 'pending');

  const result = api._applyHistoryLifecycleEnvelopeForTest(history, envelope({
    historyRequestId: 2,
    request: { mode: 'prepend', requestedCursor: 'older-2' },
    coverage: {
      level: 'tail', authoritative: true, complete: false, generation: 1,
      lowerBound: { messageId: 'older-row' }, upperBound: null,
      olderCursor: null, newerCursor: 'newer-2', gaps: [],
    },
    items: [{ id: 'older-row', historyIndex: 1 }],
  }));

  assert.equal(result.applied, true);
  assert.equal(api._historyOperationForTest(history, 2).status, 'succeeded');
  assert.equal(api._historyOperationForTest(history, 3).status, 'pending');
});
test('a superseded request in the same lane cannot apply', () => {
  const { api } = loadClient();
  const history = api._createHistoryLifecycleForTest('session-1');
  api._beginHistoryLifecycleRequestForTest(history, {
    requestId: 3, mode: 'newer', cursor: 'newer-1', requestedGeneration: 1,
  });
  api._beginHistoryLifecycleRequestForTest(history, {
    requestId: 4, mode: 'append', cursor: 'watermark-2', requestedGeneration: 1,
  });

  const result = api._applyHistoryLifecycleEnvelopeForTest(history, envelope({
    historyRequestId: 3,
    request: { mode: 'newer', requestedCursor: 'newer-1' },
    coverage: {
      level: 'tail', authoritative: true, complete: false, generation: 1,
      lowerBound: null, upperBound: { messageId: 'late-row' },
      olderCursor: null, newerCursor: null, gaps: [],
    },
    items: [{ id: 'late-row', historyIndex: 2 }],
  }));

  assert.equal(result.applied, false);
  assert.equal(result.reason, 'request_superseded');
  assert.equal(api._historyOperationForTest(history, 3).status, 'superseded');
  assert.equal(api._historyOperationForTest(history, 4).status, 'pending');
  assert.deepEqual(Array.from(history.canonical.orderedIds), []);
});
test('a stale same-mode prepend without cursor echo cannot mutate canonical history', () => {
  const { api } = loadClient();
  const history = api._createHistoryLifecycleForTest('session-1');
  api._beginHistoryLifecycleRequestForTest(history, {
    requestId: 1, mode: 'prepend', cursor: 'cursor-a', requestedGeneration: 1,
  });
  api._beginHistoryLifecycleRequestForTest(history, {
    requestId: 2, mode: 'prepend', cursor: 'cursor-b', requestedGeneration: 1,
  });

  const result = api._applyHistoryLifecycleEnvelopeForTest(history, envelope({
    historyRequestId: 1,
    request: { mode: 'prepend' },
    items: [{ id: 'stale-prepend', historyIndex: 1 }],
  }));

  assert.equal(result.applied, false);
  assert.equal(result.reason, 'request_superseded');
  assert.deepEqual(Array.from(history.canonical.orderedIds), []);
  assert.equal(api._historyOperationForTest(history, 2).status, 'pending');
});
test('a superseded newer reply cannot release its replacement lane owner', () => {
  const { api, state } = loadClient();
  state.sessions.set('session-1', { id: 'session-1', meta: { type: 'memda' } });
  const ws = api.getState('session-1');
  ws.historyRequestId = 4;
  ws.historyLifecycle = api._createHistoryLifecycleForTest('session-1');
  api._beginHistoryLifecycleRequestForTest(ws.historyLifecycle, {
    requestId: 3, mode: 'newer', cursor: 'newer-3', requestedGeneration: 1,
  });
  api._attachHistoryControllerForTest(ws, ws.historyLifecycle);
  api._beginHistoryLifecycleRequestForTest(ws.historyLifecycle, {
    requestId: 4, mode: 'append', cursor: 'watermark-4', requestedGeneration: 1,
  });

  api.handleHistory({
    id: 'session-1', historyRequestId: 3, mode: 'newer',
    request: { requestedCursor: 'newer-3' },
    messages: [{ id: 'late-row', content: 'late' }],
  });

  assert.equal(api._historyOperationForTest(ws.historyLifecycle, 3).status, 'superseded');
  assert.equal(api._historyOperationForTest(ws.historyLifecycle, 4).status, 'pending');
  assert.equal(ws.historyOperationController.isLanePending('newer'), true);
});
test('a timeout only fails the exact request lane it owns', () => {
  const { api, state } = loadClient();
  state.sessions.set('session-1', { id: 'session-1', meta: { type: 'memda' } });
  const ws = api.getState('session-1');
  const history = api._createHistoryLifecycleForTest('session-1');
  ws.historyLifecycle = history;
  api._beginHistoryLifecycleRequestForTest(history, {
    requestId: 4, mode: 'prepend', cursor: 'older-4', requestedGeneration: 1,
  });
  api._attachHistoryControllerForTest(ws, history);
  api._beginHistoryLifecycleRequestForTest(history, {
    requestId: 5, mode: 'newer', cursor: 'newer-4', requestedGeneration: 1,
  });

  api._markHistoryRequestTimedOutForTest('session-1', ws, {
    latch: 'older', requestId: 4, mode: 'prepend',
  });

  assert.equal(api._historyOperationForTest(history, 4).status, 'timed_out');
  assert.equal(api._historyOperationForTest(history, 5).status, 'pending');
  assert.equal(ws.historyOperationController.isLanePending('newer'), true);
});
test('a timeout for a superseded request cannot fail its replacement', () => {
  const { api, state } = loadClient();
  state.sessions.set('session-1', { id: 'session-1', meta: { type: 'memda' } });
  const ws = api.getState('session-1');
  const history = api._createHistoryLifecycleForTest('session-1');
  ws.historyLifecycle = history;
  api._beginHistoryLifecycleRequestForTest(history, {
    requestId: 5, mode: 'newer', cursor: 'newer-5', requestedGeneration: 1,
  });
  api._attachHistoryControllerForTest(ws, history);
  api._beginHistoryLifecycleRequestForTest(history, {
    requestId: 6, mode: 'append', cursor: 'newer-6', requestedGeneration: 1,
  });

  api._markHistoryRequestTimedOutForTest('session-1', ws, {
    latch: 'newer', requestId: 5, mode: 'newer',
  });

  assert.equal(api._historyOperationForTest(history, 5).status, 'superseded');
  assert.equal(api._historyOperationForTest(history, 6).status, 'pending');
  assert.equal(history.lastError, null);
});
test('a future response without a matching request is rejected', () => {
  const { api } = loadClient();
  const history = api._createHistoryLifecycleForTest('session-1');
  api._beginHistoryLifecycleRequestForTest(history, {
    requestId: 2, mode: 'replace', cursor: null, requestedGeneration: 1,
  });
  const result = api._applyHistoryLifecycleEnvelopeForTest(history, envelope({
    historyRequestId: 99,
    items: [{ id: 'future', content: 'must not apply' }],
  }));
  assert.equal(result.applied, false);
  assert.equal(result.reason, 'request_unknown');
  assert.equal(api._historyOperationForTest(history, 2).status, 'pending');
  assert.deepEqual(Array.from(history.canonical.orderedIds), []);
});
test('duplicate page and live delivery is idempotent by stable id', () => {
  const { api } = loadClient();
  const history = api._createHistoryLifecycleForTest('session-1');
  api._beginHistoryLifecycleRequestForTest(history, {
    requestId: 1, mode: 'replace', cursor: null, requestedGeneration: 0,
  });
  const incoming = envelope({ items: [{ id: 'row-1', content: 'first' }] });
  api._applyHistoryLifecycleEnvelopeForTest(history, incoming);
  api._applyHistoryLifecycleEventForTest(history, {
    timelineIdentity: 'timeline-1', generation: 1, item: { id: 'row-1', content: 'newest' },
  });
  assert.deepEqual(Array.from(history.canonical.orderedIds), ['row-1']);
  assert.equal(history.canonical.itemsById['row-1'].content, 'newest');
});
test('page and live duplicate delivery order keeps the newest admissible item', () => {
  const { api } = loadClient();
  const makeHistory = () => {
    const history = api._createHistoryLifecycleForTest('session-1');
    api._beginHistoryLifecycleRequestForTest(history, {
      requestId: 1, mode: 'replace', cursor: null, requestedGeneration: 0,
    });
    return history;
  };
  const pageItem = { id: 'row-1', content: 'durable-old', updatedAt: 10 };
  const liveItem = { id: 'row-1', content: 'live-new', updatedAt: 20 };
  const pageThenLive = makeHistory();
  api._applyHistoryLifecycleEnvelopeForTest(pageThenLive, envelope({ items: [pageItem] }));
  api._applyHistoryLifecycleEventForTest(pageThenLive, {
    timelineIdentity: 'timeline-1', generation: 1, item: liveItem,
  });
  const liveThenPage = makeHistory();
  api._applyHistoryLifecycleEventForTest(liveThenPage, {
    timelineIdentity: 'timeline-1', generation: 1, item: liveItem,
  });
  api._applyHistoryLifecycleEnvelopeForTest(liveThenPage, envelope({ items: [pageItem] }));

  assert.equal(pageThenLive.canonical.itemsById['row-1'].content, 'live-new');
  assert.equal(liveThenPage.canonical.itemsById['row-1'].content, 'live-new');
  assert.deepEqual(Array.from(pageThenLive.canonical.orderedIds), Array.from(liveThenPage.canonical.orderedIds));
});
test('equal-version page and live delivery converges independently of arrival order', () => {
  const { api } = loadClient();
  const makeHistory = () => {
    const history = api._createHistoryLifecycleForTest('session-1');
    api._beginHistoryLifecycleRequestForTest(history, {
      requestId: 1, mode: 'replace', cursor: null, requestedGeneration: 0,
    });
    return history;
  };
  const pageItem = { id: 'row-1', content: 'durable', timestamp: '2026-08-09T00:00:00Z' };
  const liveItem = { id: 'row-1', content: 'live', timestamp: '2026-08-09T00:00:00Z' };
  const pageThenLive = makeHistory();
  api._applyHistoryLifecycleEnvelopeForTest(pageThenLive, envelope({ items: [pageItem] }));
  api._applyHistoryLifecycleEventForTest(pageThenLive, {
    timelineIdentity: 'timeline-1', generation: 1, item: liveItem,
  });
  const liveThenPage = makeHistory();
  api._applyHistoryLifecycleEventForTest(liveThenPage, {
    timelineIdentity: 'timeline-1', generation: 1, item: liveItem,
  });
  api._applyHistoryLifecycleEnvelopeForTest(liveThenPage, envelope({ items: [pageItem] }));

  assert.equal(pageThenLive.canonical.itemsById['row-1'].content, 'live');
  assert.equal(liveThenPage.canonical.itemsById['row-1'].content, 'live');
  assert.deepEqual(
    JSON.parse(JSON.stringify(pageThenLive.canonical.itemsById['row-1'])),
    JSON.parse(JSON.stringify(liveThenPage.canonical.itemsById['row-1'])),
  );
});
test('provider message identity unifies live delivery with its durable row', () => {
  const { api } = loadClient();
  const makeHistory = () => {
    const history = api._createHistoryLifecycleForTest('session-1');
    api._beginHistoryLifecycleRequestForTest(history, {
      requestId: 1, mode: 'replace', cursor: null, requestedGeneration: 0,
    });
    return history;
  };
  const liveItem = {
    uuid: 'assistant-1', role: 'assistant', content: 'live answer',
    timestamp: '2026-08-09T00:00:00Z',
  };
  const pageItem = {
    uuid: 'assistant-1', historyRowUuid: 'row-assistant-1', historyIndex: 2,
    role: 'assistant', content: 'durable answer', timestamp: '2026-08-09T00:00:00Z',
  };
  const pageThenLive = makeHistory();
  api._applyHistoryLifecycleEnvelopeForTest(pageThenLive, envelope({ items: [pageItem] }));
  api._applyHistoryLifecycleEventForTest(pageThenLive, {
    timelineIdentity: 'timeline-1', generation: 1, item: liveItem,
  });
  const liveThenPage = makeHistory();
  api._applyHistoryLifecycleEventForTest(liveThenPage, {
    timelineIdentity: 'timeline-1', generation: 1, item: liveItem,
  });
  api._applyHistoryLifecycleEnvelopeForTest(liveThenPage, envelope({ items: [pageItem] }));

  assert.deepEqual(Array.from(pageThenLive.canonical.orderedIds), ['assistant-1']);
  assert.deepEqual(Array.from(liveThenPage.canonical.orderedIds), ['assistant-1']);
  assert.equal(pageThenLive.canonical.itemsById['assistant-1'].content, 'live answer');
  assert.equal(liveThenPage.canonical.itemsById['assistant-1'].content, 'live answer');
});
test('turn ownership unifies live activity with its durable projection', () => {
  const { api } = loadClient();
  const makeHistory = () => {
    const history = api._createHistoryLifecycleForTest('session-1');
    api._beginHistoryLifecycleRequestForTest(history, {
      requestId: 1, mode: 'replace', cursor: null, requestedGeneration: 0,
    });
    return history;
  };
  const segment = {
    kind: 'reasoning', availability: 'available', visibility: 'raw',
    messageId: 'reasoning-1', sectionId: 'section-1', text: 'provider reasoning',
  };
  const liveItem = {
    role: 'system', liveActivity: true, content: 'Memda activity log for this prompt.',
    timestamp: '2026-08-09T00:00:00Z',
    metadata: {
      source: 'memda-live-completed-turn-activity', completed: true,
      ownerMessageUuid: 'user-1', turnSegments: [segment],
    },
  };
  const pageItem = {
    ...liveItem,
    uuid: 'memda-completed-turn-assistant-1-0',
    historyRowUuid: 'row-activity-1',
    historyIndex: 1,
    metadata: { ...liveItem.metadata, source: 'memda-completed-turn-activity' },
  };
  const pageThenLive = makeHistory();
  api._applyHistoryLifecycleEnvelopeForTest(pageThenLive, envelope({ items: [pageItem] }));
  api._applyHistoryLifecycleEventForTest(pageThenLive, {
    timelineIdentity: 'timeline-1', generation: 1, item: liveItem,
  });
  const liveThenPage = makeHistory();
  api._applyHistoryLifecycleEventForTest(liveThenPage, {
    timelineIdentity: 'timeline-1', generation: 1, item: liveItem,
  });
  api._applyHistoryLifecycleEnvelopeForTest(liveThenPage, envelope({ items: [pageItem] }));

  assert.deepEqual(Array.from(pageThenLive.canonical.orderedIds), ['turn-activity:user-1']);
  assert.deepEqual(Array.from(liveThenPage.canonical.orderedIds), ['turn-activity:user-1']);
  assert.equal(
    pageThenLive.canonical.itemsById['turn-activity:user-1'].metadata.turnSegments[0].visibility,
    'raw',
  );
  assert.equal(
    liveThenPage.canonical.itemsById['turn-activity:user-1'].metadata.turnSegments[0].visibility,
    'raw',
  );
});
test('a live activity frame can use the server-stamped turnId as its stable prompt owner', () => {
  const { api } = loadClient();
  const history = api._createHistoryLifecycleForTest('session-1');
  const result = api._applyHistoryLifecycleEventForTest(history, {
    timelineIdentity: 'timeline-1',
    generation: 1,
    item: {
      role: 'system', liveActivity: true,
      content: 'Memda activity log for this prompt.',
      timestamp: 2000,
      metadata: {
        source: 'memda-live-completed-turn-activity',
        completed: true,
        turnId: 'prompt-from-response-frame',
      },
    },
  });

  assert.equal(result.applied, true);
  assert.deepEqual(Array.from(history.canonical.orderedIds), [
    'turn-activity:prompt-from-response-frame',
  ]);
});
test('a complete snapshot cannot overwrite a newer live version', () => {
  const { api } = loadClient();
  const history = api._createHistoryLifecycleForTest('session-1');
  api._beginHistoryLifecycleRequestForTest(history, {
    requestId: 1, mode: 'replace', cursor: null, requestedGeneration: 0,
  });
  api._applyHistoryLifecycleEventForTest(history, {
    timelineIdentity: 'timeline-1', generation: 1,
    item: { id: 'row-1', content: 'live-new', updatedAt: 20 },
  });
  const result = api._applyHistoryLifecycleEnvelopeForTest(history, envelope({
    coverage: {
      level: 'complete', authoritative: true, complete: true, generation: 1,
      lowerBound: null, upperBound: null, olderCursor: null, newerCursor: null, gaps: [],
    },
    items: [{ id: 'row-1', content: 'durable-old', updatedAt: 10 }],
  }));
  assert.equal(result.applied, true);
  assert.equal(history.canonical.itemsById['row-1'].content, 'live-new');
  assert.deepEqual(Array.from(history.canonical.orderedIds), ['row-1']);
});
test('a complete newer generation atomically rebases canonical history', () => {
  const { api } = loadClient();
  const history = api._createHistoryLifecycleForTest('session-1');
  api._beginHistoryLifecycleRequestForTest(history, {
    requestId: 1, mode: 'replace', cursor: null, requestedGeneration: 0,
  });
  api._applyHistoryLifecycleEnvelopeForTest(history, envelope({
    historyRequestId: 1,
    coverage: {
      level: 'complete', authoritative: true, complete: true, generation: 1,
      lowerBound: null, upperBound: null, olderCursor: null, newerCursor: null, gaps: [],
    },
    items: [{ id: 'old-row', historyIndex: 1, content: 'old generation' }],
  }));
  api._beginHistoryLifecycleRequestForTest(history, {
    requestId: 2, mode: 'replace', cursor: null, requestedGeneration: 1,
  });
  const result = api._applyHistoryLifecycleEnvelopeForTest(history, envelope({
    historyRequestId: 2,
    timeline: { identity: 'timeline-1', generation: 2, freshness: 'durable' },
    coverage: {
      level: 'complete', authoritative: true, complete: true, generation: 2,
      lowerBound: null, upperBound: null, olderCursor: null, newerCursor: null, gaps: [],
    },
    items: [{ id: 'new-row', historyIndex: 1, content: 'new generation' }],
  }));

  assert.equal(result.applied, true);
  assert.deepEqual(Array.from(history.canonical.orderedIds), ['new-row']);
  assert.equal(history.canonical.itemsById['old-row'], undefined);
  assert.equal(history.coverage.generation, 2);
  assert.equal(history.freshness.state, 'durable');
});
test('an item without stable identity is rejected instead of using array position', () => {
  const { api } = loadClient();
  const history = api._createHistoryLifecycleForTest('session-1');
  api._beginHistoryLifecycleRequestForTest(history, {
    requestId: 4, mode: 'replace', cursor: null, requestedGeneration: 0,
  });
  const result = api._applyHistoryLifecycleEnvelopeForTest(history, envelope({
    historyRequestId: 4,
    items: [{ role: 'assistant', content: 'missing identity', historyIndex: 0 }],
  }));

  assert.equal(result.applied, false);
  assert.equal(result.reason, 'stable_identity_missing');
  assert.equal(api._historyOperationForTest(history, 4).status, 'failed');
  assert.deepEqual(Array.from(history.canonical.orderedIds), []);
});
test('runtime attachment does not imply history loading', () => {
  const { api, state } = loadClient();
  const id = 'session-1';
  state.sessions.set(id, { id, meta: { type: 'memda' }, needsAttach: true });
  const ws = api.getState(id);
  assert.equal(api.historyStatusForSession(id, ws), 'idle');
});
test('a repeated older cursor terminates instead of remaining pending', () => {
  const { api } = loadClient();
  const history = api._createHistoryLifecycleForTest('session-1');
  history.coverage.generation = 1;
  history.coverage.olderCursor = 'older-1';
  api._beginHistoryLifecycleRequestForTest(history, {
    requestId: 3, mode: 'prepend', cursor: 'older-1', requestedGeneration: 1,
  });
  const result = api._applyHistoryLifecycleEnvelopeForTest(history, envelope({
    historyRequestId: 3,
    request: { mode: 'prepend', requestedCursor: 'older-1' },
  }));
  assert.equal(result.applied, false);
  assert.equal(result.reason, 'cursor_not_advanced');
  assert.equal(api._historyOperationForTest(history, 3).status, 'failed');
  assert.equal(api._historyOperationForTest(history, 3).cursor, 'older-1');
  assert.equal(api._historyOperationForTest(history, 3).requestedGeneration, 1);
});
test('a reply for a different requested cursor is rejected', () => {
  const { api } = loadClient();
  const history = api._createHistoryLifecycleForTest('session-1');
  api._beginHistoryLifecycleRequestForTest(history, {
    requestId: 4, mode: 'prepend', cursor: 'older-2', requestedGeneration: 1,
  });
  const result = api._applyHistoryLifecycleEnvelopeForTest(history, envelope({
    historyRequestId: 4,
    request: { mode: 'prepend', requestedCursor: 'older-1' },
    items: [{ id: 'wrong-page' }],
  }));
  assert.equal(result.applied, false);
  assert.equal(result.reason, 'cursor_mismatch');
  assert.deepEqual(Array.from(history.canonical.orderedIds), []);
});
test('a legacy reply without echoed cursor remains compatible with its owned request', () => {
  const { api } = loadClient();
  const history = api._createHistoryLifecycleForTest('session-1');
  api._beginHistoryLifecycleRequestForTest(history, {
    requestId: 4, mode: 'prepend', cursor: 'older-2', requestedGeneration: 1,
  });
  const result = api._applyHistoryLifecycleEnvelopeForTest(history, envelope({
    historyRequestId: 4,
    request: { mode: 'prepend' },
    coverage: {
      level: 'tail', authoritative: true, complete: false, generation: 1,
      lowerBound: null, upperBound: null, olderCursor: null, newerCursor: null, gaps: [],
    },
    items: [{ id: 'legacy-page' }],
  }));
  assert.equal(result.applied, true);
  assert.deepEqual(Array.from(history.canonical.orderedIds), ['legacy-page']);
});
test('a reply older than the requested generation is rejected', () => {
  const { api } = loadClient();
  const history = api._createHistoryLifecycleForTest('session-1');
  api._beginHistoryLifecycleRequestForTest(history, {
    requestId: 5, mode: 'replace', cursor: null, requestedGeneration: 3,
  });
  const result = api._applyHistoryLifecycleEnvelopeForTest(history, envelope({
    historyRequestId: 5,
    timeline: { identity: 'timeline-1', generation: 2, freshness: 'durable' },
    coverage: {
      level: 'complete', authoritative: true, complete: true, generation: 2,
      lowerBound: null, upperBound: null, olderCursor: null, newerCursor: null, gaps: [],
    },
    items: [{ id: 'old-generation' }],
  }));
  assert.equal(result.applied, false);
  assert.equal(result.reason, 'generation_stale');
  assert.deepEqual(Array.from(history.canonical.orderedIds), []);
  assert.equal(history.freshness.state, 'stale');
  assert.equal(api._historyOperationForTest(history, 5).status, 'failed');
});
test('same-generation prepend expands coverage without losing the newer boundary', () => {
  const { api } = loadClient();
  const history = api._createHistoryLifecycleForTest('session-1');
  history.coverage = {
    level: 'tail', authoritative: true, complete: false, generation: 2,
    lowerBound: { messageId: 'row-10' }, upperBound: { messageId: 'row-20' },
    olderCursor: 'older-10', newerCursor: null, gaps: [],
  };
  api._beginHistoryLifecycleRequestForTest(history, {
    requestId: 6, mode: 'prepend', cursor: 'older-10', requestedGeneration: 2,
  });
  const result = api._applyHistoryLifecycleEnvelopeForTest(history, envelope({
    historyRequestId: 6,
    request: { mode: 'prepend', requestedCursor: 'older-10' },
    timeline: { identity: 'timeline-1', generation: 2, freshness: 'durable' },
    coverage: {
      level: 'tail', authoritative: true, complete: false, generation: 2,
      lowerBound: { messageId: 'row-1' }, upperBound: { messageId: 'row-9' },
      olderCursor: null, newerCursor: null, gaps: [],
    },
    items: [{ id: 'row-1', historyIndex: 1 }],
  }));
  assert.equal(result.applied, true);
  assert.deepEqual(history.coverage.lowerBound, { messageId: 'row-1' });
  assert.deepEqual(history.coverage.upperBound, { messageId: 'row-20' });
  assert.equal(history.coverage.olderCursor, null);
});
test('degraded rows merge without establishing empty or complete coverage', () => {
  const { api } = loadClient();
  const history = api._createHistoryLifecycleForTest('session-1');
  api._beginHistoryLifecycleRequestForTest(history, {
    requestId: 7, mode: 'replace', cursor: null, requestedGeneration: 0,
  });
  api._applyHistoryLifecycleEnvelopeForTest(history, envelope({
    historyRequestId: 7,
    items: [{ id: 'partial-row', historyIndex: 2 }],
    result: { status: 'degraded', source: 'rows', reason: 'partial_window' },
    coverage: {
      level: 'gapped', authoritative: false, complete: false, generation: 1,
      lowerBound: null, upperBound: null, olderCursor: null, newerCursor: null,
      gaps: [{ reason: 'partial_window' }],
    },
  }));
  assert.deepEqual(Array.from(history.canonical.orderedIds), ['partial-row']);
  assert.equal(history.coverage.complete, false);
  assert.equal(api._deriveHistoryPresentationForTest(history).mode, 'content');
  assert.equal(api._deriveHistoryPresentationForTest(history).stale, true);
});
// sibling: a catching-up page with no evidence merges as content and its coverage is a
// tail, never establishing empty or complete coverage either.
test('catching-up rows merge as a tail without establishing empty or complete coverage', () => {
  const { api } = loadClient();
  const history = api._createHistoryLifecycleForTest('session-1');
  api._beginHistoryLifecycleRequestForTest(history, {
    requestId: 7, mode: 'replace', cursor: null, requestedGeneration: 0,
  });
  api._applyHistoryLifecycleEnvelopeForTest(history, envelope({
    historyRequestId: 7,
    items: [{ id: 'lag-row', historyIndex: 2 }],
    result: { status: 'degraded', source: 'rows', reason: 'rows_behind', transient: true },
    coverage: {
      level: 'tail', authoritative: false, complete: false, generation: 1,
      lowerBound: null, upperBound: null, olderCursor: null, newerCursor: null, gaps: [],
      catchingUp: true, lag: { bytes: 100, seconds: 1 },
    },
  }));
  assert.deepEqual(Array.from(history.canonical.orderedIds), ['lag-row']);
  assert.equal(history.coverage.level, 'tail');
  assert.equal(history.coverage.complete, false);
  assert.equal(api._deriveHistoryPresentationForTest(history).mode, 'content');
});
test('degraded gap evidence is retained after authoritative tail coverage', () => {
  const { api } = loadClient();
  const history = api._createHistoryLifecycleForTest('session-1');
  history.canonical.itemsById['row-1'] = { id: 'row-1', historyIndex: 1 };
  history.canonical.orderedIds.push('row-1');
  history.coverage = {
    level: 'tail', authoritative: true, complete: false, generation: 1,
    orderingGeneration: 1, lowerBound: null, upperBound: null,
    olderCursor: null, newerCursor: null, gaps: [],
  };
  api._beginHistoryLifecycleRequestForTest(history, {
    requestId: 7, mode: 'replace', cursor: null, requestedGeneration: 1,
    requestedOrderingGeneration: 1,
  });
  const result = api._applyHistoryLifecycleEnvelopeForTest(history, envelope({
    historyRequestId: 7,
    result: { status: 'degraded', source: 'rows', reason: 'partial_window' },
    coverage: {
      level: 'gapped', authoritative: false, complete: false, generation: 1,
      orderingGeneration: 1, lowerBound: null, upperBound: null,
      olderCursor: null, newerCursor: null,
      gaps: [{ reason: 'partial_window', repair: { mode: 'prepend', cursor: 'older-gap-1' } }],
    },
    items: [{ id: 'row-2', historyIndex: 2 }],
  }));
  assert.equal(result.applied, true);
  assert.equal(history.coverage.level, 'gapped');
  assert.equal(history.coverage.gaps.length, 1);
  assert.deepEqual(JSON.parse(JSON.stringify(api._historyGapRepairRequestForTest(history))), {
    mode: 'prepend', before: 'older-gap-1',
  });
  assert.deepEqual(Array.from(history.canonical.orderedIds), ['row-1', 'row-2']);
});
test('applying the same complete envelope twice is idempotent', () => {
  const { api } = loadClient();
  const history = api._createHistoryLifecycleForTest('session-1');
  api._beginHistoryLifecycleRequestForTest(history, {
    requestId: 8, mode: 'replace', cursor: null, requestedGeneration: 0,
  });
  const complete = envelope({
    historyRequestId: 8,
    coverage: {
      level: 'complete', authoritative: true, complete: true, generation: 3,
      lowerBound: { messageId: 'row-1' }, upperBound: { messageId: 'row-1' },
      olderCursor: null, newerCursor: null, gaps: [],
    },
    timeline: { identity: 'timeline-1', generation: 3, freshness: 'durable' },
    items: [{ id: 'row-1', historyIndex: 1, content: 'stable' }],
  });
  api._applyHistoryLifecycleEnvelopeForTest(history, complete);
  api._applyHistoryLifecycleEnvelopeForTest(history, complete);
  assert.deepEqual(Array.from(history.canonical.orderedIds), ['row-1']);
  assert.equal(history.canonical.itemsById['row-1'].content, 'stable');
  assert.equal(history.coverage.complete, true);
});
test('a rejected admission cannot mutate canonical items or coverage', () => {
  const { api } = loadClient();
  const history = api._createHistoryLifecycleForTest('session-1');
  history.canonical.itemsById.known = { id: 'known', historyIndex: 1 };
  history.canonical.orderedIds.push('known');
  history.coverage = {
    level: 'complete', authoritative: true, complete: true, generation: 2,
    orderingGeneration: 7, lowerBound: null, upperBound: null,
    olderCursor: null, newerCursor: null, gaps: [],
  };
  api._beginHistoryLifecycleRequestForTest(history, {
    requestId: 9, mode: 'replace', cursor: null, requestedGeneration: 2,
    requestedOrderingGeneration: 7,
  });

  const result = api._applyHistoryLifecycleEnvelopeForTest(history, envelope({
    historyRequestId: 9,
    coverage: {
      level: 'complete', authoritative: true, complete: true, generation: 2,
      orderingGeneration: 7, lowerBound: null, upperBound: null,
      olderCursor: null, newerCursor: null, gaps: [],
    },
    items: [],
  }), { accepted: false, reason: 'durable_floor_preserved' });

  assert.equal(result.applied, false);
  assert.equal(result.reason, 'durable_floor_preserved');
  assert.deepEqual(Array.from(history.canonical.orderedIds), ['known']);
  assert.equal(history.coverage.complete, true);
  assert.equal(api._historyOperationForTest(history, 9).status, 'failed');
  assert.equal(api._historyOperationForTest(history, 9).terminalReason, 'durable_floor_preserved');
  assert.equal(api._deriveHistoryPresentationForTest(history).pending, false);
});
test('pagination from a newer ordering generation requires rebase without merging rows', () => {
  const { api } = loadClient();
  const history = api._createHistoryLifecycleForTest('session-1');
  history.canonical.itemsById.known = { id: 'known', historyIndex: 10 };
  history.canonical.orderedIds.push('known');
  history.coverage = {
    level: 'tail', authoritative: true, complete: false, generation: 3,
    orderingGeneration: 4, lowerBound: null, upperBound: null,
    olderCursor: 'older-10', newerCursor: null, gaps: [],
  };
  api._beginHistoryLifecycleRequestForTest(history, {
    requestId: 10, mode: 'prepend', cursor: 'older-10', requestedGeneration: 3,
    requestedOrderingGeneration: 4,
  });

  const result = api._applyHistoryLifecycleEnvelopeForTest(history, envelope({
    historyRequestId: 10,
    request: { mode: 'prepend', requestedCursor: 'older-10' },
    coverage: {
      level: 'tail', authoritative: true, complete: false, generation: 3,
      orderingGeneration: 5, lowerBound: null, upperBound: null,
      olderCursor: 'older-1', newerCursor: null, gaps: [],
    },
    items: [{ id: 'wrong-generation', historyIndex: 1 }],
  }));

  assert.equal(result.applied, false);
  assert.equal(result.reason, 'ordering_generation_changed');
  assert.deepEqual(Array.from(history.canonical.orderedIds), ['known']);
  assert.equal(history.freshness.state, 'stale');
});
test('gap repair targets the cursor carried by the missing range', () => {
  const { api } = loadClient();
  const history = api._createHistoryLifecycleForTest('session-1');
  history.coverage.gaps = [{
    reason: 'partial_window',
    repair: { mode: 'prepend', cursor: 'older-gap-1' },
  }];

  assert.deepEqual(JSON.parse(JSON.stringify(api._historyGapRepairRequestForTest(history))), {
    mode: 'prepend',
    before: 'older-gap-1',
  });
});
test('shadow telemetry exports measured indicator evidence with a hashed session key', () => {
  const { api, state, sent } = loadClient();
  const id = 'session-123456789';
  state.sessions.set(id, { id, meta: { type: 'memda' } });
  const ws = api.getState(id);
  ws._historyLifecycleIndicator = {
    requestId: 11,
    shown: true,
    shownAt: Date.now() - 25,
    visibleMs: 25,
  };
  const event = api._recordHistoryLifecycleTelemetryForTest(id, ws, {
    reason: 'ok',
    request: { requestId: 11, mode: 'replace', startedAt: Date.now() - 50 },
  });

  assert.notEqual(event.sessionIdHash, id.slice(0, 8));
  assert.equal(event.indicatorShown, true);
  assert.ok(event.indicatorVisibleMs >= 25);
  const exported = sent.find((message) => message.type === 'client-diag'
    && message.event === 'memda-history-lifecycle');
  assert.ok(exported);
  assert.equal(exported.id, undefined);
  assert.equal(exported.details.sessionIdHash.length, 8);
  assert.equal(exported.details.requestId, 11);
});
test('cursor failure telemetry exports request shape without the raw cursor', () => {
  const { api, state, sent } = loadClient();
  const id = 'session-cursor-diagnostic';
  state.sessions.set(id, { id, meta: { type: 'memda' } });
  const ws = api.getState(id);
  const history = api._createHistoryLifecycleForTest(id);
  ws.historyLifecycle = history;
  api._beginHistoryLifecycleRequestForTest(history, {
    requestId: 12,
    mode: 'prepend',
    cursor: 'older-12',
    requestedGeneration: 8,
    requestedOrderingGeneration: 3,
  });
  const controller = api._historyControllerForTest(history);
  controller.fail(12, 'cursor_not_advanced');
  const request = controller.operation(12);
  api._attachHistoryControllerForTest(ws, history);
  api._recordHistoryLifecycleTelemetryForTest(id, ws, {
    reason: 'cursor_not_advanced',
    request,
  });

  const exported = sent.find((message) => message.event === 'memda-history-lifecycle');
  assert.equal(exported.details.requestedCursorPresent, true);
  assert.equal('requestedCursor' in exported.details, false);
  assert.equal(exported.details.requestedGeneration, 8);
  assert.equal(exported.details.requestedOrderingGeneration, 3);
});
test('presentation ignores legacy loading fields and derives from controller lanes', () => {
  const { api, state, window } = loadClient();
  const id = 'session-1';
  state.sessions.set(id, { id, meta: { type: 'memda' }, _memdaHistoryLoading: true });
  const ws = api.getState(id);
  const history = api._createHistoryLifecycleForTest(id);
  history.coverage = {
    level: 'complete', authoritative: true, complete: true, generation: 1,
    lowerBound: null, upperBound: null, olderCursor: null, newerCursor: null, gaps: [],
  };
  ws.historyLifecycle = history;
  ws.historyStatus = 'loading';

  assert.equal(api._historyPresentationForSessionForTest(id, ws).mode, 'empty');
  window.CTM_MEMDA_HISTORY_LIFECYCLE_PRESENTATION = false;
  assert.equal(api._historyPresentationForSessionForTest(id, ws).mode, 'empty');
  assert.equal(ws.historyLifecycle.coverage.complete, true);
  assert.equal(window.__CTM_MEMDA_HISTORY_PROTOCOL_EVENTS, undefined);
});
test('lifecycle telemetry is bounded without a legacy-presentation authority', () => {
  const { api, state, window } = loadClient();
  const id = 'session-1';
  state.sessions.set(id, { id, meta: { type: 'memda' }, _memdaHistoryLoading: true });
  const ws = api.getState(id);
  ws.historyStatus = 'loading';
  ws.historyLifecycle = api._createHistoryLifecycleForTest(id);
  ws.historyLifecycle.coverage = {
    level: 'complete', authoritative: true, complete: true, generation: 4,
    lowerBound: null, upperBound: null, olderCursor: null, newerCursor: null, gaps: [],
  };
  const event = api._recordHistoryLifecycleTelemetryForTest(id, ws, {
    reason: 'ok',
    request: { requestId: 7, mode: 'replace', startedAt: Date.now() - 5 },
  });
  assert.equal(event.mismatchReason, '');
  assert.equal(event.timelineGeneration, 4);
  assert.equal(event.indicatorShown, false);

  for (let i = 0; i < 250; i += 1) {
    api._recordHistoryLifecycleTelemetryForTest(id, ws, { reason: 'repeat' });
  }
  assert.equal(window.__CTM_MEMDA_HISTORY_LIFECYCLE_EVENTS.length, 200);
});

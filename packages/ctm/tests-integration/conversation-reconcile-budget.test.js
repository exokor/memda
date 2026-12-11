'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const { waitFor } = require('../../../tools/wait-for');

const streamViewPath = path.resolve(__dirname, '../public/js/stream-view.js');

function loadStreamView() {
  delete require.cache[streamViewPath];
  return require(streamViewPath);
}

function classes(node) {
  return String(node.className || '').split(/\s+/).filter(Boolean);
}

function makeNode(key, text) {
  const node = {
    className: 'review-msg',
    dataset: { messageId: key },
    textContent: text,
    children: [],
    parentNode: null,
    isConnected: true,
    classList: {
      contains(value) {
        return classes(node).includes(value);
      },
      add(value) {
        node.className = Array.from(new Set([...classes(node), value])).join(' ');
      },
      remove(value) {
        node.className = classes(node).filter(item => item !== value).join(' ');
      },
    },
    querySelectorAll() {
      return [];
    },
    querySelector() {
      return null;
    },
    replaceWith(next) {
      const parent = node.parentNode;
      const index = parent ? parent.children.indexOf(node) : -1;
      if (index >= 0) {
        parent.children[index] = next;
        next.parentNode = parent;
        node.parentNode = null;
        node.isConnected = false;
      }
    },
    remove() {
      node.parentNode?.removeChild(node);
    },
  };
  return node;
}

function makeContainer(nodes) {
  const container = {
    children: [],
    dataset: {},
    scrollTop: 0,
    scrollHeight: 100,
    clientHeight: 100,
    appendChild(node) {
      node.parentNode?.removeChild?.(node);
      if (!this.children.includes(node)) this.children.push(node);
      node.parentNode = this;
      node.isConnected = true;
      return node;
    },
    insertBefore(node, before) {
      node.parentNode?.removeChild?.(node);
      const index = before ? this.children.indexOf(before) : -1;
      this.children.splice(index >= 0 ? index : this.children.length, 0, node);
      node.parentNode = this;
      node.isConnected = true;
      return node;
    },
    removeChild(node) {
      const index = this.children.indexOf(node);
      if (index >= 0) this.children.splice(index, 1);
      node.parentNode = null;
      node.isConnected = false;
      return node;
    },
    contains(node) {
      return this.children.includes(node);
    },
    getBoundingClientRect() {
      return { left: 0, top: 0, width: 500, height: 100 };
    },
    querySelector(selector) {
      if (!String(selector).includes('conversation-syncing-chip')) return null;
      return this.children.find(node => classes(node).includes('conversation-syncing-chip')) || null;
    },
  };
  Object.defineProperty(container, 'firstChild', {
    get() {
      return this.children[0] || null;
    },
  });
  for (const node of nodes) container.appendChild(node);
  return container;
}

test('conversation page normalization keeps the v4 catching-up state and the row HWM', () => {
  const api = loadStreamView();
  const rowHwm = {
    projectionEpoch: 7,
    maxRowId: 42,
    rowCount: 40,
    maxMessageIndex: 39,
  };
  const page = api._normalizeConversationPage({
    contractVersion: 4,
    status: 'syncing',
    turns: [],
    rowHwm,
  });

  assert.equal(page.contractVersion, 4);
  assert.equal(page.catchingUp, true);
  assert.equal(page.coverage.authoritative, false);
  assert.deepEqual(api._normalizeConversationRowHwm(page), { ...rowHwm, rowMaxTimestamp: '' });
});

test('conversation reconcile yields between nodes once an 8ms slice expires', async t => {
  const previousWindow = globalThis.window;
  const previousBudget = globalThis.createSliceBudget;
  t.after(() => {
    globalThis.window = previousWindow;
    globalThis.createSliceBudget = previousBudget;
  });
  globalThis.window = { CTM_CONVO_RECONCILE_BUDGET: '1' };
  let checks = 0;
  let yields = 0;
  globalThis.createSliceBudget = ({ budgetMs }) => {
    assert.equal(budgetMs, 8);
    return {
      start() {},
      shouldYield() {
        checks += 1;
        return checks % 3 === 0;
      },
      async yield() {
        yields += 1;
      },
    };
  };

  const api = loadStreamView();
  assert.equal(typeof api._reconcileConversationPageDom, 'function');
  const existing = Array.from({ length: 24 }, (_, index) => makeNode(`m${index}`, `old ${index}`));
  const staged = Array.from({ length: 24 }, (_, index) => makeNode(`m${index}`, `old ${index}`));
  const container = makeContainer(existing);

  const committed = await api._reconcileConversationPageDom(container, makeContainer(staged));

  assert.equal(committed, true);
  assert.ok(yields >= 4, `expected several reconcile yields, got ${yields}`);
  assert.deepEqual(container.children, existing, 'unchanged keyed rows retain their nodes');
});

// The reconciler "restores before yielding so the browser never paints
// that intermediate layout as a one-turn jump". What is preserved is the ANCHOR
// ROW'S VIEWPORT OFFSET -- the row the reader is looking at must not move.
// Assigning a pre-prepend absolute scrollTop is retired, so asserting
// `scrollTop === 75` after two rows are prepended above the anchor is asserting
// the OLD mechanism: keeping the anchor still while content grows above it
// REQUIRES scrollTop to increase by exactly that content's height.
//
// The fake container therefore gets real geometry (a rect derived from child
// index and scrollTop) so the anchor can be captured and its drift measured,
// which is what the production path does via _captureConversationScrollAnchor /
// _restoreConversationScrollAnchor.
const ROW_H = 40;

function withMeasurableGeometry(container) {
  container.getBoundingClientRect = () => ({ left: 0, top: 0, width: 500, height: container.clientHeight });
  const baseQuerySelector = container.querySelector.bind(container);
  container.querySelector = (selector) => {
    if (String(selector).includes('data-message-id')) {
      return container.children.find(node => node.dataset && node.dataset.messageId) || null;
    }
    return baseQuerySelector(selector);
  };
  for (const node of container.children) measurable(container, node);
  return container;
}

// A row's on-screen box is a pure function of where it sits in the list and how
// far the scroller is scrolled -- the same relationship a real layout has, which
// is what makes drift correction meaningful here.
function measurable(container, node) {
  node.getBoundingClientRect = () => {
    const index = container.children.indexOf(node);
    return { left: 0, width: 500, height: ROW_H, top: index * ROW_H - container.scrollTop, bottom: index * ROW_H - container.scrollTop + ROW_H };
  };
  return node;
}

function offsetOf(container, node) {
  return node.getBoundingClientRect().top - container.getBoundingClientRect().top;
}

test('conversation reconcile restores the anchor row offset before yielding after a DOM mutation', async t => {
  const previousWindow = globalThis.window;
  const previousBudget = globalThis.createSliceBudget;
  t.after(() => {
    globalThis.window = previousWindow;
    globalThis.createSliceBudget = previousBudget;
  });
  globalThis.window = { CTM_CONVO_RECONCILE_BUDGET: '1' };

  const anchorRow = makeNode('m1', 'one');
  const container = withMeasurableGeometry(makeContainer([
    anchorRow,
    makeNode('m2', 'two'),
  ]));
  container.scrollTop = 75;
  container.scrollHeight = 1000;
  container.clientHeight = 100;
  // Where the reader's row sits before anything is prepended. This is the value
  // the paint boundary must preserve.
  const offsetBefore = offsetOf(container, anchorRow);
  assert.equal(offsetBefore, -75, 'precondition: the anchor row starts 75px above the viewport top');

  let mutated = false;
  let verifiedPaintBoundary = false;
  let offsetAtYield = null;
  const originalInsertBefore = container.insertBefore;
  container.insertBefore = function insertBeforeWithLayoutShift(node, before) {
    const result = originalInsertBefore.call(this, node, before);
    // A prepend that grows content above the anchor without a scrollTop
    // correction drags the anchor down the viewport -- the "one-turn jump".
    this.scrollTop -= 80;
    mutated = true;
    return result;
  };
  globalThis.createSliceBudget = () => ({
    start() {},
    shouldYield() {
      return mutated && !verifiedPaintBoundary;
    },
    async yield() {
      offsetAtYield = offsetOf(container, anchorRow);
      verifiedPaintBoundary = true;
    },
  });

  const api = loadStreamView();
  const committed = await api._reconcileConversationPageDom(container, makeContainer([
    makeNode('m0', 'zero'),
    makeNode('m0b', 'zero b'),
    makeNode('m1', 'one'),
    makeNode('m2', 'two'),
  ]));

  assert.equal(committed, true);
  assert.equal(verifiedPaintBoundary, true, 'the budget yielded at least once after a mutation');
  // The contract: the reader's row is where it was BEFORE the browser gets a
  // chance to paint. Without the restore this was -75 + 80 = 5 (an 80px jump).
  assert.ok(Math.abs(offsetAtYield - offsetBefore) <= 0.5,
    `anchor row must be restored before the browser can paint (was ${offsetAtYield}, expected ~${offsetBefore})`);
  // And it still holds after the reconcile completes.
  assert.ok(Math.abs(offsetOf(container, anchorRow) - offsetBefore) <= 0.5,
    'anchor row offset survives the completed reconcile');
});

test('stale async reconcile cannot commit after a newer token wins', async t => {
  const previousWindow = globalThis.window;
  const previousBudget = globalThis.createSliceBudget;
  t.after(() => {
    globalThis.window = previousWindow;
    globalThis.createSliceBudget = previousBudget;
  });
  globalThis.window = { CTM_CONVO_RECONCILE_BUDGET: '1' };
  let releaseFirst;
  let budgetCount = 0;
  globalThis.createSliceBudget = () => {
    budgetCount += 1;
    const thisBudget = budgetCount;
    let checked = false;
    return {
      start() {},
      shouldYield() {
        if (checked) return false;
        checked = true;
        return true;
      },
      yield() {
        if (thisBudget !== 1) return Promise.resolve();
        return new Promise(resolve => {
          releaseFirst = resolve;
        });
      },
    };
  };

  const api = loadStreamView();
  const original = makeNode('same', 'original');
  const container = makeContainer([original]);
  const stalePromise = api._reconcileConversationPageDom(
    container,
    makeContainer([makeNode('same', 'stale')]),
  );
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(typeof releaseFirst, 'function');

  const latestCommitted = await api._reconcileConversationPageDom(
    container,
    makeContainer([makeNode('same', 'latest')]),
  );
  releaseFirst();
  const staleCommitted = await stalePromise;

  assert.equal(latestCommitted, true);
  assert.equal(staleCommitted, false);
  assert.equal(container.children[0].textContent, 'latest');
});

test('conversation reconcile budgets compact replacement DOM mutations', async t => {
  const previousWindow = globalThis.window;
  const previousBudget = globalThis.createSliceBudget;
  t.after(() => {
    globalThis.window = previousWindow;
    globalThis.createSliceBudget = previousBudget;
  });
  globalThis.window = { CTM_CONVO_RECONCILE_BUDGET: '1' };
  let now = 0;
  let mutationsInSlice = 0;
  const mutationCountsAtYield = [];
  globalThis.createSliceBudget = ({ budgetMs }) => {
    assert.equal(budgetMs, 8);
    let sliceStartedAt = now;
    return {
      start() {
        sliceStartedAt = now;
      },
      shouldYield() {
        return now - sliceStartedAt >= budgetMs;
      },
      async yield() {
        mutationCountsAtYield.push(mutationsInSlice);
        mutationsInSlice = 0;
        sliceStartedAt = now;
      },
    };
  };

  const api = loadStreamView();
  const existing = Array.from({ length: 8 }, (_, index) => makeNode('', `old ${index}`));
  const staged = Array.from({ length: 8 }, (_, index) => makeNode('', `new ${index}`));
  const container = makeContainer(existing);
  const originalRemoveChild = container.removeChild;
  const originalAppendChild = container.appendChild;
  const originalInsertBefore = container.insertBefore;
  container.removeChild = function(node) {
    now += 5;
    mutationsInSlice += 1;
    return originalRemoveChild.call(this, node);
  };
  container.appendChild = function(node) {
    now += 5;
    mutationsInSlice += 1;
    return originalAppendChild.call(this, node);
  };
  container.insertBefore = function(node, before) {
    now += 5;
    mutationsInSlice += 1;
    return originalInsertBefore.call(this, node, before);
  };

  const committed = await api._reconcileConversationPageDom(container, makeContainer(staged));

  assert.equal(committed, true);
  assert.ok(mutationCountsAtYield.length >= 6, 'compact replacement must yield during DOM apply');
  assert.ok(
    Math.max(...mutationCountsAtYield, mutationsInSlice) <= 2,
    `too many DOM mutations in one 8ms slice: ${mutationCountsAtYield.join(',')},${mutationsInSlice}`,
  );
  assert.deepEqual(container.children, staged);
});

test('conversation reconcile stops DOM apply when its token changes after a mutation', async t => {
  const previousWindow = globalThis.window;
  const previousBudget = globalThis.createSliceBudget;
  t.after(() => {
    globalThis.window = previousWindow;
    globalThis.createSliceBudget = previousBudget;
  });
  globalThis.window = { CTM_CONVO_RECONCILE_BUDGET: '1' };
  globalThis.createSliceBudget = () => ({
    start() {},
    shouldYield() {
      return false;
    },
    async yield() {},
  });

  const api = loadStreamView();
  const staged = Array.from({ length: 4 }, (_, index) => makeNode('', `new ${index}`));
  const container = makeContainer([]);
  const originalInsertBefore = container.insertBefore;
  let applied = 0;
  container.insertBefore = function(node, before) {
    applied += 1;
    const result = originalInsertBefore.call(this, node, before);
    if (applied === 1) this._ctmConversationReconcileToken += 1;
    return result;
  };

  const committed = await api._reconcileConversationPageDom(container, makeContainer(staged));

  assert.equal(committed, false);
  assert.equal(applied, 1);
  assert.deepEqual(container.children, [staged[0]]);
});

test('CTM_CONVO_RECONCILE_BUDGET=0 executes the synchronous legacy path', async t => {
  const previousWindow = globalThis.window;
  const previousBudget = globalThis.createSliceBudget;
  t.after(() => {
    globalThis.window = previousWindow;
    globalThis.createSliceBudget = previousBudget;
  });
  globalThis.window = { CTM_CONVO_RECONCILE_BUDGET: '0' };
  globalThis.createSliceBudget = () => {
    throw new Error('legacy reconcile must not create a slice budget');
  };

  const api = loadStreamView();
  const original = makeNode('same', 'original');
  const container = makeContainer([original]);
  const replacement = makeNode('same', 'replacement');
  const committed = await api._reconcileConversationPageDom(
    container,
    makeContainer([replacement]),
  );

  assert.equal(committed, true);
  assert.equal(container.children[0], replacement);
});

test('conversation HWM supersession compares projection epoch then max row id only', () => {
  const api = loadStreamView();
  assert.equal(api._conversationRowHwmBehind(
    { projectionEpoch: 4, maxRowId: 8, rowCount: 100, maxMessageIndex: 99 },
    { projectionEpoch: 4, maxRowId: 9, rowCount: 1, maxMessageIndex: 0 },
  ), true);
  assert.equal(api._conversationRowHwmBehind(
    { projectionEpoch: 4, maxRowId: 9, rowCount: 1, maxMessageIndex: 0 },
    { projectionEpoch: 4, maxRowId: 9, rowCount: 999, maxMessageIndex: 998 },
  ), false, 'derived counters cannot supersede an equal authoritative HWM');
  assert.equal(api._conversationRowHwmBehind(
    { projectionEpoch: 5, maxRowId: 1 },
    { projectionEpoch: 4, maxRowId: 999 },
  ), false, 'a newer projection epoch outranks max row id');
});

test('conversation lookup errors outrank an empty alias response', async t => {
  const previousFetch = globalThis.fetch;
  const previousRecent = globalThis.allRecentSessions;
  t.after(() => { globalThis.fetch = previousFetch; globalThis.allRecentSessions = previousRecent; });
  globalThis.allRecentSessions = [{ id: 'ctm', agentSessionId: 'agent' }];
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    if (calls === 1) return { ok: true, status: 200, json: async () => ({ messages: [] }), headers: new Map() };
    return { ok: false, status: 500, headers: new Map() };
  };
  const api = loadStreamView();
  await assert.rejects(api._fetchConversationPage('ctm', {}), /failed \(500\)/);
});

test('conversation lookup aborts a candidate at the configured timeout', async t => {
  const previousFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = previousFetch; });
  // The deadline is the subject here, so it is driven by a FAKE timer rather than a shrunken
  // production timeout: no `timeoutMs` override, the module's own default is ticked to. Nothing
  // in this test waits on wall-clock time, so host load cannot change the verdict.
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let aborted = false;
  globalThis.fetch = (_url, options) => new Promise((resolve, reject) => {
    options.signal.addEventListener('abort', () => { aborted = true; reject(new Error('aborted')); });
  });
  const api = loadStreamView();
  const pending = api._fetchConversationPage('timeout', {});
  const rejection = assert.rejects(
    pending,
    error => error?.code === 'CTM_CONVERSATION_HISTORY_TIMEOUT',
  );
  assert.equal(aborted, false, 'a candidate is not aborted before its deadline elapses');
  t.mock.timers.tick(20_000); // _fetchConversationPage's production default (timeoutMs || 20_000)
  await rejection;
});

test('bounded conversation reconcile restores staged order without removing omitted keyed rows', async t => {
  const previousWindow = globalThis.window;
  const previousBudget = globalThis.createSliceBudget;
  t.after(() => { globalThis.window = previousWindow; globalThis.createSliceBudget = previousBudget; });
  globalThis.window = { CTM_CONVO_RECONCILE_BUDGET: '1' };
  globalThis.createSliceBudget = () => ({ start() {}, shouldYield: () => false, async yield() {} });
  const api = loadStreamView();
  const stale = makeNode('stale', 'stale');
  const container = makeContainer([makeNode('b', 'B'), stale, makeNode('a', 'A')]);
  await api._reconcileConversationPageDom(container, makeContainer([
    makeNode('a', 'A'), makeNode('b', 'B'), makeNode('c', 'C'),
  ]));
  assert.deepEqual(container.children.map(node => node.dataset.messageId), ['a', 'b', 'c', 'stale']);
  assert.equal(stale.isConnected, true, 'bounded page omission is not a deletion contract');
});

test('authoritative window projection removes only keyed nodes outside the selected window', async t => {
  const previousWindow = globalThis.window;
  t.after(() => { globalThis.window = previousWindow; });
  globalThis.window = { CTM_CONVO_RECONCILE_BUDGET: '1' };
  const api = loadStreamView();
  const omitted = makeNode('old', 'Old');
  const retained = makeNode('keep', 'Keep');
  const container = makeContainer([omitted, retained]);

  await api._reconcileConversationPageDom(container, makeContainer([
    makeNode('keep', 'Keep'), makeNode('new', 'New'),
  ]), { removeOmitted: true });

  assert.deepEqual(container.children.map(node => node.dataset.messageId), ['keep', 'new']);
  assert.equal(container.children[0], retained, 'unchanged keyed node is reused');
  assert.equal(omitted.isConnected, false);
});

test('CTM_CONVO_RECONCILE_BUDGET=0 preserves legacy hidden page bookkeeping', async t => {
  const previousWindow = globalThis.window;
  const previousDocument = globalThis.document;
  t.after(() => {
    globalThis.window = previousWindow;
    globalThis.document = previousDocument;
  });
  globalThis.window = { CTM_CONVO_RECONCILE_BUDGET: '0' };
  globalThis.document = {
    addEventListener() {},
    createElement() {
      throw new Error('legacy hidden page must not create DOM');
    },
  };

  const api = loadStreamView();
  const view = makeContainer([]);
  view.style = { display: 'none' };
  view.dataset = { sessionId: 'legacy-hidden' };
  const page = {
    messages: [],
    catchingUp: true,
    rowHwm: {
      rowCount: 12,
      maxRowId: 44,
      maxMessageIndex: 11,
      projectionEpoch: 3,
    },
  };

  const applied = await api._applyConversationPage('legacy-hidden', view, page, 7);

  assert.equal(applied, true);
  assert.equal(view._ctmRowHwm, undefined);
  // `importState` is the import-truth stamp (_rememberConversationImportState):
  // every applied page records whether the rows are behind, because
  // `store_behind` is the only honest input for MR.recomputeTurnStatus's
  // `import_gap` reason. It is additive, and the expectation stays an EXACT
  // deep-equal so unexpected dataset pollution is still caught.
  assert.deepEqual(view.dataset, { sessionId: 'legacy-hidden', importState: 'in_sync' });
  assert.deepEqual(api._streamState._pendingConversationPages.get('legacy-hidden'), {
    convView: view,
    page,
    token: 7,
  });
});

test('CTM_CONVO_RECONCILE_BUDGET=0 dispatches the exact legacy catch-up path before hidden gating', () => {
  const source = fs.readFileSync(streamViewPath, 'utf8');
  const start = source.indexOf('function _kickConversationCatchUp(sessionId, msg)');
  const end = source.indexOf('\nfunction _resumeConversationFreshnessOnVisible', start);
  assert.ok(start >= 0 && end > start);
  const body = source.slice(start, end);
  const legacyDispatch = body.indexOf('_kickConversationCatchUpLegacy(sessionId, msg)');
  const hiddenCheck = body.indexOf('document.hidden');

  assert.ok(legacyDispatch >= 0, 'kill switch must dispatch the literal legacy catch-up helper');
  assert.ok(hiddenCheck < 0 || legacyDispatch < hiddenCheck, 'legacy dispatch must precede hidden gating');
});

test('hidden conversation page records HWM, syncing state, and pending bookkeeping', async t => {
  const previousWindow = globalThis.window;
  const previousDocument = globalThis.document;
  t.after(() => {
    globalThis.window = previousWindow;
    globalThis.document = previousDocument;
  });
  globalThis.window = { CTM_CONVO_RECONCILE_BUDGET: '1' };
  globalThis.document = {
    addEventListener() {},
    createElement() {
      throw new Error('fresh hidden page must not create DOM');
    },
  };

  const api = loadStreamView();
  const view = makeContainer([]);
  view.style = { display: 'none' };
  view.dataset = { sessionId: 'hidden' };
  view.querySelector = () => null;
  const page = {
    messages: [],
    catchingUp: false,
    partial: false,
    rowHwm: {
      rowCount: 12,
      maxRowId: 44,
      maxMessageIndex: 11,
      projectionEpoch: 3,
    },
  };

  const applied = await api._applyConversationPage('hidden', view, page, 7);

  assert.equal(applied, true);
  assert.equal(view.dataset.rowCount, '12');
  assert.equal(view.dataset.rowMaxId, '44');
  assert.equal(view.dataset.syncing, '0');
  assert.deepEqual(api._streamState._pendingConversationPages.get('hidden'), {
    convView: view,
    page,
    token: 7,
    incomingHwm: view._ctmRowHwm,
  });
});

test('conversation-updated push is retained but does not kick catch-up while hidden', t => {
  const previousWindow = globalThis.window;
  const previousDocument = globalThis.document;
  const previousCss = globalThis.CSS;
  t.after(() => {
    globalThis.window = previousWindow;
    globalThis.document = previousDocument;
    globalThis.CSS = previousCss;
  });
  globalThis.window = { CTM_CONVO_RECONCILE_BUDGET: '1' };
  globalThis.document = {
    hidden: true,
    visibilityState: 'hidden',
    addEventListener() {},
    querySelector() {
      return null;
    },
  };
  globalThis.CSS = { escape: value => String(value) };

  const api = loadStreamView();
  const hwm = {
    rowHwm: {
      rowCount: 20,
      maxRowId: 99,
      maxMessageIndex: 19,
      projectionEpoch: 4,
    },
  };
  api._kickConversationCatchUp('hidden-push', hwm);

  assert.deepEqual(
    api._streamState._pendingConversationCatchUpHwm.get('hidden-push'),
    {
      rowCount: 20,
      maxRowId: 99,
      maxMessageIndex: 19,
      rowMaxTimestamp: '',
      projectionEpoch: 4,
    },
  );
  assert.equal(api._conversationCatchUps.has('hidden-push'), false);
});

// The Conversation tab requests contract v4 (whole turns); one promptless turn carrying the text.
function v4Page(text) {
  return {
    contractVersion: 4, status: 'ready', generation: '2', hasOlder: false, hasNewer: false, turnCount: 1,
    turns: [{
      turnId: 't1', ordinal: 0, kind: 'human', firstPositionKey: '00000|a', startedAtMs: 1, endedAtMs: 2,
      rowCount: 1, byteCount: text.length, entries: [{
        kind: 'answer', stableKeys: ['a1'], text, createdAtMs: 2, final: true, hiddenReasoningCount: 0,
      }],
    }],
  };
}

test('visibility recovery atomically owns retained max HWM through concurrent pushes and responses', async t => {
  const previousWindow = globalThis.window;
  const previousDocument = globalThis.document;
  const previousCss = globalThis.CSS;
  const previousFetch = globalThis.fetch;
  const previousMR = globalThis.MR;
  t.after(() => {
    globalThis.window = previousWindow;
    globalThis.document = previousDocument;
    globalThis.CSS = previousCss;
    globalThis.fetch = previousFetch;
    globalThis.MR = previousMR;
  });
  // The window render path now projects turns through the message renderer
  // (MR.buildTurns / recomputeTurnStatus / createConversationTurn),
  // which the browser supplies as a global -- without it the path throws
  // `MR is not defined` before any HWM bookkeeping runs. This test is about
  // retained-HWM ownership, not turn markup, so the stub walks the real sequence
  // and returns no nodes (the caller already guards on a falsy turn element).
  globalThis.MR = {
    buildTurns: records => records.map((record, index) => ({ key: `turn:t${index}`, type: 'prompt', record })),
    recomputeTurnStatus: () => {},
    createConversationTurn: () => null,
    conversationTurnOpenByDefault: () => false,
    isToolActivityEvent: () => false,
  };
  let hidden = true;
  let view = null;
  globalThis.window = { CTM_CONVO_RECONCILE_BUDGET: '1' };
  globalThis.document = {
    get hidden() {
      return hidden;
    },
    get visibilityState() {
      return hidden ? 'hidden' : 'visible';
    },
    addEventListener() {},
    querySelector() {
      return view;
    },
    querySelectorAll() {
      return [];
    },
    createElement() {
      const node = makeContainer([]);
      node.className = '';
      node.dataset = {};
      node.style = {};
      node.setAttribute = () => {};
      // A transient/degraded page now presents a retry banner (retry button) via
      // _setConversationHistoryBanner, which calls addEventListener on the created button.
      node.addEventListener = () => {};
      node.remove = function remove() { this.parentNode?.removeChild?.(this); };
      node.classList = {
        contains(value) { return classes(node).includes(value); },
        add(value) { node.className = Array.from(new Set([...classes(node), value])).join(' '); },
        remove(value) { node.className = classes(node).filter(item => item !== value).join(' '); },
      };
      return node;
    },
  };
  globalThis.CSS = { escape: value => String(value) };

  const api = loadStreamView();
  const sessionId = 'retained-hwm';
  view = makeContainer([makeNode('existing', 'existing transcript')]);
  view.style = { display: 'none' };
  view.dataset = { sessionId };
  const retainedHigh = {
    rowCount: 70,
    maxRowId: 110,
    maxMessageIndex: 69,
    rowMaxTimestamp: '2026-07-30T11:00:00.000Z',
    projectionEpoch: 4,
  };
  view._ctmRowHwm = retainedHigh;

  api._kickConversationCatchUp(sessionId, {
    rowHwm: retainedHigh,
  });

  assert.deepEqual(api._streamState._pendingConversationCatchUpHwm.get(sessionId), retainedHigh);
  assert.equal(api._conversationCatchUps.has(sessionId), false);

  const fetchResolvers = [];
  globalThis.fetch = () => new Promise(resolve => {
    fetchResolvers.push(body => resolve({
      ok: true,
      status: 200,
      headers: { get() { return null; } },
      async json() {
        return body;
      },
    }));
  });

  hidden = false;
  view.style.display = 'flex';
  api._resumeConversationFreshnessOnVisible();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(fetchResolvers.length, 1);
  const owner = api._conversationCatchUps.get(sessionId);
  assert.ok(owner, 'forced prime must register catch-up ownership before fetch');
  assert.equal(owner.running, true);
  assert.deepEqual(owner.requestedHwm, retainedHigh);
  assert.equal(
    api._streamState._pendingConversationCatchUpHwm.has(sessionId),
    false,
    'retained HWM transfers only after token ownership is registered',
  );
  const ownerToken = owner.token;

  api._kickConversationCatchUp(sessionId, {
    rowHwm: {
      rowCount: 60,
      maxRowId: 100,
      maxMessageIndex: 59,
      rowMaxTimestamp: '2026-07-30T10:00:00.000Z',
      projectionEpoch: 4,
    },
  });
  assert.equal(api._conversationCatchUps.get(sessionId).token, ownerToken);
  assert.deepEqual(api._conversationCatchUps.get(sessionId).requestedHwm, retainedHigh);

  api._kickConversationCatchUp(sessionId, {
    rowHwm: {
      rowCount: 80,
      maxRowId: 120,
      maxMessageIndex: 79,
      rowMaxTimestamp: '2026-07-30T12:00:00.000Z',
      projectionEpoch: 4,
    },
  });
  const latestRequested = {
    rowCount: 80,
    maxRowId: 120,
    maxMessageIndex: 79,
    rowMaxTimestamp: '2026-07-30T12:00:00.000Z',
    projectionEpoch: 4,
  };
  assert.equal(api._conversationCatchUps.get(sessionId).token, ownerToken);
  assert.deepEqual(api._conversationCatchUps.get(sessionId).requestedHwm, latestRequested);

  fetchResolvers.shift()({
    ...v4Page('first response'),
    rowHwm: {
      rowCount: 75,
      maxRowId: 115,
      maxMessageIndex: 74,
      rowMaxTimestamp: '2026-07-30T11:30:00.000Z',
      projectionEpoch: 4,
    },
  });
  assert.equal(await waitFor(() => api._conversationCatchUps.get(sessionId)?.running === false
    || fetchResolvers.length === 1, { label: 'the first response settles or the next retry is dispatched' }), true);

  const afterFirst = api._conversationCatchUps.get(sessionId);
  assert.ok(afterFirst, 'first response below current max must remain scheduled');
  assert.deepEqual(afterFirst.requestedHwm, latestRequested);
  if (!afterFirst.running) {
    assert.ok(afterFirst.timer);
    api._kickConversationCatchUp(sessionId, { rowHwm: retainedHigh });
    assert.equal(await waitFor(() => fetchResolvers.length === 1, { label: 'the retry is in flight' }), true);
  }
  assert.equal(fetchResolvers.length, 1, 'the next retry is the sole in-flight request');
  assert.equal(api._conversationCatchUps.get(sessionId).token, ownerToken);
  assert.deepEqual(api._conversationCatchUps.get(sessionId).requestedHwm, latestRequested);

  fetchResolvers.shift()({
    ...v4Page('second response'),
    rowHwm: latestRequested,
  });
  assert.equal(await waitFor(() => !api._conversationCatchUps.has(sessionId), { label: 'the catch-up retires once the page is current' }), true);
  assert.equal(api._conversationCatchUps.has(sessionId), false);
  assert.equal(api._streamState._pendingConversationCatchUpHwm.has(sessionId), false);
});

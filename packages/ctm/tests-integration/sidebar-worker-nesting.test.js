'use strict';

// Unit coverage for the sidebar worker-nesting helpers added to public/index.html —
// _workerRowHtml() (compact worker-row markup) and _groupWorkerUnits() (nests a
// worker's unit next to its parent's without ever touching the parent unit's own
// {key, html}). Sliced out of index.html and run in a vm sandbox, following the
// same pattern as tests-integration/active-session-collapse.test.js, so these run
// without a browser/Playwright.

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const test = require('node:test');
const vm = require('vm');
const { extractFunctionSource } = require('../tests/helpers/source-slice');

const indexHtmlPath = path.join(__dirname, '..', 'public', 'index.html');
const coreUtilPath = path.join(__dirname, '..', 'public', 'js', 'core', '01-util.js');

function loadHelpers() {
  const html = fs.readFileSync(indexHtmlPath, 'utf8');
  const coreUtil = fs.readFileSync(coreUtilPath, 'utf8');

  const workerRowHtmlSrc = extractFunctionSource(html, '_workerRowHtml', { kind: 'function' }).text;
  // _workerRowHtml renders the status pill class through the one shared helper.
  const statusTagClassesSrc = extractFunctionSource(html, 'statusTagClasses', { kind: 'function' }).text;
  const groupWorkerUnitsSrc = extractFunctionSource(html, '_groupWorkerUnits', { kind: 'function' }).text;
  const patchKeyedSrc = extractFunctionSource(html, '_patchKeyedSessionList', { kind: 'function' }).text;
  const htmlToNodeSrc = extractFunctionSource(html, '_sessionListHtmlToNode', { kind: 'function' }).text;
  // _groupWorkerUnits' toggle-unit insertion calls these.
  // Terminal is the server's meta.workerTerminal stamp (read inline by _groupWorkerUnits).
  const workerTreeSrc = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'core', 'worker-tree.js'), 'utf8');
  // The ONE grid -- every row/toggle depth is capped by the tree module's own constant.
  const treeSrc = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'core', 'active-session-tree.js'), 'utf8');
  const isExpandedSrc = extractFunctionSource(html, '_isWorkerGroupExpanded', { kind: 'function' }).text;
  const toggleHtmlSrc = extractFunctionSource(html, '_workerParentToggleHtml', { kind: 'function' }).text;
  // The persisted fold toggle and the reviewIds collector.
  const setExpandedSrc = extractFunctionSource(html, '_setWorkerGroupExpanded', { kind: 'function' }).text;
  const collectReviewIdsSrc = extractFunctionSource(html, '_collectReviewIds', { kind: 'function' }).text;
  const allLeavesSrc = extractFunctionSource(html, 'allLeaves', { kind: 'function' }).text;

  // Minimal fake DOM for _sessionListHtmlToNode + _patchKeyedSessionList, mirroring
  // tests-integration/active-session-collapse.test.js's fakeNode/list fixture:
  // each fake node stores its raw outerHTML (no real parsing — every unit string
  // is a single root element and the assertions only read the concatenated html).
  function fakeNode(outerHTML) {
    return {
      outerHTML,
      parentNode: null,
      get nextSibling() {
        if (!this.parentNode) return null;
        const i = this.parentNode.childNodes.indexOf(this);
        return i >= 0 && i + 1 < this.parentNode.childNodes.length ? this.parentNode.childNodes[i + 1] : null;
      },
    };
  }
  function makeList() {
    return {
      childNodes: [],
      get firstChild() { return this.childNodes[0] || null; },
      get html() { return this.childNodes.map(n => n.outerHTML || '').join(''); },
      appendChild(child) { child.parentNode = this; this.childNodes.push(child); return child; },
      insertBefore(child, ref) {
        child.parentNode = this;
        const existingIndex = this.childNodes.indexOf(child);
        if (existingIndex >= 0) this.childNodes.splice(existingIndex, 1);
        if (!ref) { this.childNodes.push(child); return child; }
        const i = this.childNodes.indexOf(ref);
        if (i < 0) this.childNodes.push(child);
        else this.childNodes.splice(i, 0, child);
        return child;
      },
      removeChild(child) {
        const i = this.childNodes.indexOf(child);
        if (i >= 0) this.childNodes.splice(i, 1);
        child.parentNode = null;
        return child;
      },
      replaceChild(newChild, oldChild) {
        const i = this.childNodes.indexOf(oldChild);
        if (i < 0) return oldChild;
        newChild.parentNode = this;
        this.childNodes[i] = newChild;
        oldChild.parentNode = null;
        return oldChild;
      },
    };
  }

  const context = {
    state: { sessions: new Map(), activeTab: null, workerExpandedParents: {} },
    getSessionStatus(s) { return (s && s._status) || { cls: 'idle', text: 'Idle' }; },
    activeSessionDisplayLabel(s, id) { return (s && s.meta && (s.meta.title || s.meta.label)) || id; },
    _clientAgentTypeForSession(s) { return (s && s.meta && s.meta.agentType) || 'claude'; },
    providerIconSvg() { return '<svg class="provider-icon"></svg>'; },
    document: {
      createElement(tag) {
        if (tag === 'template') {
          const tpl = {
            content: { firstElementChild: null },
            set innerHTML(html) { tpl.content.firstElementChild = fakeNode(html); },
            get innerHTML() { return tpl.content.firstElementChild?.outerHTML || ''; },
          };
          return tpl;
        }
        return { tag };
      },
    },
  };
  context.window = context;
  context.activeSessionJsArg = (value) => String(value || '');
  // _setWorkerGroupExpanded persists through savePref + re-renders; both are recorded
  // so the test can assert the persisted map without a DOM.
  context.savedPrefs = [];
  context.savePref = (name, value) => { context.savedPrefs.push([name, value]); };
  context.renderSessionList = () => {};
  vm.createContext(context);
  vm.runInContext(coreUtil, context, { filename: 'public/js/core/01-util.js' });
  vm.runInContext(statusTagClassesSrc, context, { filename: 'index.html#statusTagClasses' });
  vm.runInContext(workerRowHtmlSrc, context, { filename: 'index.html#_workerRowHtml' });
  vm.runInContext(workerTreeSrc, context, { filename: 'public/js/core/worker-tree.js' });
  vm.runInContext(treeSrc, context, { filename: 'public/js/core/active-session-tree.js' });
  vm.runInContext(isExpandedSrc, context, { filename: 'index.html#_isWorkerGroupExpanded' });
  vm.runInContext(toggleHtmlSrc, context, { filename: 'index.html#_workerParentToggleHtml' });
  vm.runInContext(groupWorkerUnitsSrc, context, { filename: 'index.html#_groupWorkerUnits' });
  vm.runInContext(patchKeyedSrc, context, { filename: 'index.html#_patchKeyedSessionList' });
  vm.runInContext(htmlToNodeSrc, context, { filename: 'index.html#_sessionListHtmlToNode' });
  // allLeaves backs _collectReviewIds' split-pane walk.
  vm.runInContext(setExpandedSrc, context, { filename: 'index.html#_setWorkerGroupExpanded' });
  vm.runInContext(allLeavesSrc, context, { filename: 'index.html#allLeaves' });
  vm.runInContext(collectReviewIdsSrc, context, { filename: 'index.html#_collectReviewIds' });

  return { context, makeList };
}

function workerSession(overrides = {}) {
  const { meta: metaOverrides, ...rest } = overrides;
  return {
    ...rest,
    meta: {
      id: 'worker-1',
      title: 'Fix the flaky test',
      label: 'Fix the flaky test',
      agentRole: 'worker',
      parentAgentSessionId: 'parent-1',
      model_selected: 'claude-sonnet-5',
      agentType: 'claude',
      ...metaOverrides,
    },
  };
}

function parentSession(overrides = {}) {
  const { meta: metaOverrides, ...rest } = overrides;
  return {
    ...rest,
    meta: {
      id: 'parent-1',
      title: 'Delegated worker campaign',
      label: 'Delegated worker campaign',
      agentType: 'claude',
      ...metaOverrides,
    },
  };
}

function parentUnitHtml(id) {
  return `<div class="session-group" data-session-id="${id}"><div class="session-item" data-session-id="${id}"><span class="label">Delegated worker campaign</span></div></div>`;
}

test('a worker renders nested under its parent behind a toggle unit, with a model-chip, never .worker-badge/.agent-badge', () => {
  const { context } = loadHelpers();
  const parentId = 'parent-1';
  const workerId = 'worker-1';
  context.state.sessions.set(parentId, parentSession());
  context.state.sessions.set(workerId, workerSession());

  const units = [
    { key: 'sess:' + parentId, html: parentUnitHtml(parentId) },
    { key: 'sess:' + workerId, html: '<div class="session-item" data-session-id="worker-1">placeholder</div>' },
  ];
  const sessions = [[parentId, context.state.sessions.get(parentId)], [workerId, context.state.sessions.get(workerId)]];

  const grouped = context._groupWorkerUnits(units, sessions);

  // A non-terminal (default 'idle' cls from the mocked getSessionStatus, never 'exited') child
  // keeps its parent group expanded by default, so the parent unit, the toggle unit, and the
  // (still-visible) worker unit all render. The status-less worker reads as Idle (its row chip),
  // so the aggregate no longer calls it "working".
  assert.strictEqual(grouped.length, 3);
  assert.strictEqual(grouped[0].key, 'sess:' + parentId);
  assert.strictEqual(grouped[0].html, parentUnitHtml(parentId));
  assert.strictEqual(grouped[1].key, 'worker-toggle:' + parentId);
  assert.match(grouped[1].html, /class="worker-toggle"/);
  assert.match(grouped[1].html, /aria-expanded="true"/);
  assert.match(grouped[1].html, /1 worker · 1 idle/);
  assert.strictEqual(grouped[2].key, 'sess:' + workerId);
  assert.match(grouped[2].html, /class="session-item worker nested/);
  assert.doesNotMatch(grouped[2].html, /worker-badge/);
  assert.match(grouped[2].html, /<span class="model-chip">claude-sonnet-5<\/span>/);
  assert.doesNotMatch(grouped[2].html, /agent-badge/);
});

test('a nested worker row sits one depth below its lead on the one grid (lead 0 -> 1, lead 1 -> 2)', () => {
  const { context } = loadHelpers();
  const parentId = 'parent-1';
  const workerId = 'worker-1';
  context.state.sessions.set(parentId, parentSession());
  context.state.sessions.set(workerId, workerSession());
  const sessions = [[parentId, context.state.sessions.get(parentId)], [workerId, context.state.sessions.get(workerId)]];
  const leadAt = (depth) => [
    { key: 'sess:' + parentId, html: `<div class="session-group"><div class="session-item" data-depth="${depth}"><span class="label">Delegated worker campaign</span></div></div>` },
    { key: 'sess:' + workerId, html: 'placeholder' },
  ];
  const top = context._groupWorkerUnits(leadAt(0), sessions);
  assert.match(top.find(u => u.key === 'worker-toggle:' + parentId).html, /data-depth="1"/, 'the toggle lines up with the rows it discloses');
  assert.match(top.find(u => u.key === 'sess:' + workerId).html, /data-depth="1"/);
  assert.match(top.find(u => u.key === 'sess:' + workerId).html, /class="session-icon-slot"/, 'the glyph sits in the shared 24px column, never a pin button');
  const nested = context._groupWorkerUnits(leadAt(1), sessions);
  assert.match(nested.find(u => u.key === 'worker-toggle:' + parentId).html, /data-depth="2"/);
  assert.match(nested.find(u => u.key === 'sess:' + workerId).html, /data-depth="2"/);
});

test('a worker whose parent is not in the visible list renders flat with a "worker of <parent>" tooltip and never disappears', () => {
  const { context } = loadHelpers();
  const parentId = 'parent-1';
  const workerId = 'worker-1';
  // Parent still exists in state.sessions (title lookup for the tooltip) but has
  // no unit of its own in the currently rendered/visible units array.
  context.state.sessions.set(parentId, parentSession());
  context.state.sessions.set(workerId, workerSession());

  const units = [
    { key: 'sess:' + workerId, html: '<div class="session-item" data-session-id="worker-1">placeholder</div>' },
  ];
  const sessions = [[workerId, context.state.sessions.get(workerId)]];

  const grouped = context._groupWorkerUnits(units, sessions);

  // One-tree rule: a worker whose lead is not rendered joins the "Workers without a lead" group.
  assert.deepStrictEqual(Array.from(grouped.map(u => u.key)),['worker-toggle:__leadless__', 'sess:' + workerId], 'the worker unit must never be dropped');
  assert.match(grouped[0].html, /Workers without a lead/);
  assert.doesNotMatch(grouped[1].html, /\bnested\b/, 'a hidden parent must render flat, not indented');
  assert.match(grouped[1].html, /title="worker of Delegated worker campaign"/);
});

test('native subagent rows activate the read-only child viewer without selecting the lead', () => {
  const { context } = loadHelpers();
  const html = context.nativeSubagentRowHtml({
    nativeOf: 'lead-1',
    item: { key: 'codex:child-1', id: 'child-1', provider: 'codex', label: 'Inspect files', model: 'gpt-5-codex', status: 'running' },
  }, {
    escHtml(value) { return context.escHtml(value); },
    providerIconSvg() { return ''; },
    statusTagClasses(status) { return 'status-tag ' + status.cls; },
    isNativeActive(leadId, key) { return leadId === 'lead-1' && key === 'codex:child-1'; },
  });

  assert.match(html, /class="session-item worker nested native active"/);
  assert.match(html, /aria-current="true"/);
  assert.match(html, /data-native-review-lead="lead-1"/);
  assert.match(html, /data-native-review-key="codex:child-1"/);
  assert.match(html, /role="button"/);
  assert.match(html, /tabindex="0"/);
  assert.doesNotMatch(html, /onclick=/);
});

test('every dynamic string in a worker row is escHtml\'d (model_selected containing "<")', () => {
  const { context } = loadHelpers();
  const parentId = 'parent-1';
  const workerId = 'worker-1';
  context.state.sessions.set(parentId, parentSession());
  context.state.sessions.set(workerId, workerSession({
    meta: { model_selected: '<img src=x onerror=alert(1)>', title: '<script>evil()</script>' },
  }));

  const units = [
    { key: 'sess:' + parentId, html: parentUnitHtml(parentId) },
    { key: 'sess:' + workerId, html: 'placeholder' },
  ];
  const sessions = [[parentId, context.state.sessions.get(parentId)], [workerId, context.state.sessions.get(workerId)]];

  const grouped = context._groupWorkerUnits(units, sessions);
  const workerHtml = grouped.find(u => u.key === 'sess:' + workerId).html;

  assert.doesNotMatch(workerHtml, /<img/);
  assert.doesNotMatch(workerHtml, /<script>evil/);
  assert.match(workerHtml, /&lt;img src=x onerror=alert\(1\)&gt;/);
  assert.match(workerHtml, /&lt;script&gt;evil\(\)&lt;\/script&gt;/);
});

test('the keyed reconcile reuses the parent DOM node across a nested worker\'s status change', () => {
  const { context, makeList } = loadHelpers();
  const parentId = 'parent-1';
  const workerId = 'worker-1';
  const parent = parentSession();
  const worker = workerSession();
  worker._status = { cls: 'running', text: 'Running' };
  context.state.sessions.set(parentId, parent);
  context.state.sessions.set(workerId, worker);
  const sessions = [[parentId, parent], [workerId, worker]];

  function buildUnits() {
    return [
      { key: 'sess:' + parentId, html: parentUnitHtml(parentId) },
      { key: 'sess:' + workerId, html: 'placeholder' },
    ];
  }

  // Both statuses stay in the same (non-terminal, non-idle) bucket, so the toggle unit in
  // between (index 1) is unaffected by this status change too.
  const list = makeList();
  context._patchKeyedSessionList(list, context._groupWorkerUnits(buildUnits(), sessions));
  assert.strictEqual(list.childNodes.length, 3);
  const parentNodeBefore = list.childNodes[0];
  const toggleNodeBefore = list.childNodes[1];
  const workerNodeBefore = list.childNodes[2];
  assert.match(workerNodeBefore.outerHTML, /Running/);

  // Change ONLY the worker's own status text (same aggregate bucket) and re-render.
  worker._status = { cls: 'running', text: 'Streaming' };
  context._patchKeyedSessionList(list, context._groupWorkerUnits(buildUnits(), sessions));

  assert.strictEqual(list.childNodes.length, 3);
  assert.strictEqual(list.childNodes[0], parentNodeBefore, 'the parent DOM node must be reused, not replaced, when only the nested worker changes');
  assert.strictEqual(list.childNodes[1], toggleNodeBefore, 'the toggle node is reused when the aggregate (non-terminal working count) does not change');
  assert.notStrictEqual(list.childNodes[2], workerNodeBefore, 'the worker node itself is expected to rebuild since its own html changed');
  assert.match(list.childNodes[2].outerHTML, /Streaming/);
});

// An all-terminal parent collapses by default and omits its children entirely.
test('an all-terminal parent collapses by default and omits its children entirely', () => {
  const { context } = loadHelpers();
  const parentId = 'parent-1';
  const workerId = 'worker-1';
  const parent = parentSession();
  const worker = workerSession();
  worker._status = { cls: 'exited', text: 'Exited' };
  worker.meta.workerTerminal = true;
  context.state.sessions.set(parentId, parent);
  context.state.sessions.set(workerId, worker);
  const units = [
    { key: 'sess:' + parentId, html: parentUnitHtml(parentId) },
    { key: 'sess:' + workerId, html: 'placeholder' },
  ];
  const sessions = [[parentId, parent], [workerId, worker]];

  const grouped = context._groupWorkerUnits(units, sessions);
  assert.strictEqual(grouped.length, 2, 'toggle unit only -- the terminal child is omitted');
  assert.strictEqual(grouped[1].key, 'worker-toggle:' + parentId);
  assert.match(grouped[1].html, /aria-expanded="false"/);
  assert.match(grouped[1].html, /1 worker · done/);

  // An explicit user toggle always wins over the terminal-children default. An expanded group
  // folds its non-failed terminal kid behind ONE collapsed "N done" sub-toggle, so the child row
  // itself still does not render -- the sub-toggle does, in its place.
  context.state.workerExpandedParents[parentId] = true;
  const groupedExplicit = context._groupWorkerUnits(units, sessions);
  assert.deepStrictEqual(Array.from(groupedExplicit.map(u => u.key)), ['sess:' + parentId, 'worker-toggle:' + parentId, 'worker-done:' + parentId], 'an explicit expand shows the done sub-toggle, not the folded row');
  assert.match(groupedExplicit[1].html, /aria-expanded="true"/);
  assert.match(groupedExplicit[2].html, /class="worker-toggle worker-done-fold"/);
  assert.match(groupedExplicit[2].html, /aria-expanded="false"/);
  assert.match(groupedExplicit[2].html, /1 done/);

  // The sub-toggle's own open state ('done:'+parentId) reveals the folded row.
  context.state.workerExpandedParents['done:' + parentId] = true;
  const groupedFolded = context._groupWorkerUnits(units, sessions);
  assert.strictEqual(groupedFolded[2].key, 'worker-done:' + parentId);
  assert.match(groupedFolded[2].html, /aria-expanded="true"/);
  assert.strictEqual(groupedFolded[3].key, 'sess:' + workerId);
});

test('a failed worker row carries its failure message as the tooltip, and the toggle flags it', () => {
  const { context } = loadHelpers();
  const parentId = 'parent-1';
  const workerId = 'worker-1';
  const parent = parentSession();
  const worker = workerSession({ meta: { worker_failure: { source: 'exit', class: 'terminal', message: 'worker exited 1' } } });
  worker._status = { cls: 'exited', text: 'Exited' };
  worker.meta.workerTerminal = true;
  context.state.sessions.set(parentId, parent);
  context.state.sessions.set(workerId, worker);
  context.state.workerExpandedParents[parentId] = true;
  const units = [
    { key: 'sess:' + parentId, html: parentUnitHtml(parentId) },
    { key: 'sess:' + workerId, html: 'placeholder' },
  ];
  const sessions = [[parentId, parent], [workerId, worker]];

  const grouped = context._groupWorkerUnits(units, sessions);
  const toggleHtml = grouped.find(u => u.key === 'worker-toggle:' + parentId).html;
  const workerHtml = grouped.find(u => u.key === 'sess:' + workerId).html;
  assert.match(toggleHtml, /has-failed/);
  assert.match(toggleHtml, /1 failed/);
  assert.match(workerHtml, /title="worker exited 1"/);
});

// ---------------------------------------------------------------------------------------------
// A
// finished (terminal, non-failed) kid folds behind ONE collapsed "N done" sub-toggle; an idle
// worker is labelled idle, not working; a failed kid never folds; the reviewIds collector maps a
// reader tab from the tab's OWN record (native-subagent-review.js tabInfo), never by re-parsing.
function terminalWorker(id, parentId, extraMeta = {}) {
  const w = workerSession({ meta: { id, parentAgentSessionId: parentId, workerTerminal: true, ...extraMeta } });
  w._status = { cls: 'exited', text: 'Exited' };
  return w;
}

test('an expanded group shows its working row + one collapsed "N done" sub-toggle; opening the sub-toggle reveals the folded rows', () => {
  const { context } = loadHelpers();
  const parentId = 'parent-1';
  const parent = parentSession();
  const working = workerSession({ meta: { id: 'worker-1', parentAgentSessionId: parentId } });
  working._status = { cls: 'running', text: 'Streaming' };
  const done1 = terminalWorker('worker-2', parentId);
  const done2 = terminalWorker('worker-3', parentId);
  for (const [id, s] of [[parentId, parent], ['worker-1', working], ['worker-2', done1], ['worker-3', done2]]) context.state.sessions.set(id, s);
  context.state.workerExpandedParents[parentId] = true;
  const units = [
    { key: 'sess:' + parentId, html: parentUnitHtml(parentId) },
    { key: 'sess:worker-1', html: 'placeholder' },
    { key: 'sess:worker-2', html: 'placeholder' },
    { key: 'sess:worker-3', html: 'placeholder' },
  ];
  const sessions = [[parentId, parent], ['worker-1', working], ['worker-2', done1], ['worker-3', done2]];

  const grouped = context._groupWorkerUnits(units, sessions);
  assert.deepStrictEqual(Array.from(grouped.map(u => u.key)), [
    'sess:' + parentId, 'worker-toggle:' + parentId, 'sess:worker-1', 'worker-done:' + parentId,
  ], 'one collapsed done sub-toggle replaces both finished rows');
  assert.match(grouped[1].html, /3 workers · 1 working · 2 done/);
  assert.match(grouped[3].html, /class="worker-toggle worker-done-fold"/);
  assert.match(grouped[3].html, /aria-expanded="false"/);
  assert.match(grouped[3].html, /2 done/);

  // The collapsed default is genuine -- the finished rows are not in the DOM at all.
  assert.ok(!grouped.some(u => u.key === 'sess:worker-2'), 'a folded row is not emitted');
  assert.ok(!grouped.some(u => u.key === 'sess:worker-3'), 'a folded row is not emitted');

  context.state.workerExpandedParents['done:' + parentId] = true;
  const opened = context._groupWorkerUnits(units, sessions);
  assert.deepStrictEqual(Array.from(opened.map(u => u.key)), [
    'sess:' + parentId, 'worker-toggle:' + parentId, 'sess:worker-1', 'worker-done:' + parentId, 'sess:worker-2', 'sess:worker-3',
  ], 'opening the sub-toggle appends the folded rows after it');
  assert.match(opened[3].html, /aria-expanded="true"/);
});

test('a failed kid renders as a row and is never folded; a done sibling still folds', () => {
  const { context } = loadHelpers();
  const parentId = 'parent-1';
  const parent = parentSession();
  const failed = terminalWorker('worker-1', parentId, { worker_failure: { source: 'exit', class: 'terminal', message: 'worker exited 1' } });
  const done = terminalWorker('worker-2', parentId);
  for (const [id, s] of [[parentId, parent], ['worker-1', failed], ['worker-2', done]]) context.state.sessions.set(id, s);
  context.state.workerExpandedParents[parentId] = true;
  const units = [
    { key: 'sess:' + parentId, html: parentUnitHtml(parentId) },
    { key: 'sess:worker-1', html: 'placeholder' },
    { key: 'sess:worker-2', html: 'placeholder' },
  ];
  const sessions = [[parentId, parent], ['worker-1', failed], ['worker-2', done]];

  const grouped = context._groupWorkerUnits(units, sessions);
  assert.deepStrictEqual(Array.from(grouped.map(u => u.key)), [
    'sess:' + parentId, 'worker-toggle:' + parentId, 'sess:worker-1', 'worker-done:' + parentId,
  ], 'the failure stays in sight; only its done sibling folds');
  assert.match(grouped[1].html, /1 failed/);
  assert.match(grouped[3].html, /1 done/);
  assert.match(grouped[2].html, /title="worker exited 1"/);
});

// The failed signal the sidebar reads is the SERVER's own failed verdict, not the cold-only
// failure object. The
// session-list broadcast is a lightweight pass (server/parts/44-session-payload.js
// `allowColdRead = !lightweight && !stormSafe`), so the DB-derived `meta.worker_failure` object is
// absent on every sidebar frame -- including one the server settled `terminal_status === 'failed'`.
// The reliable per-frame field is the `workerFailed` boolean, stamped beside `workerTerminal` from
// the same durable row. A terminal worker the server calls failed must render as its own row and
// count as failed -- never fold behind "N done", never read "done".
test('a terminal worker the server chipped failed (workerFailed, no failure object) renders as its own row and counts as failed', () => {
  const { context } = loadHelpers();
  const parentId = 'parent-1';
  const parent = parentSession();
  const failed = terminalWorker('worker-1', parentId, { workerFailed: true });
  const done = terminalWorker('worker-2', parentId);
  for (const [id, s] of [[parentId, parent], ['worker-1', failed], ['worker-2', done]]) context.state.sessions.set(id, s);
  context.state.workerExpandedParents[parentId] = true;
  const units = [
    { key: 'sess:' + parentId, html: parentUnitHtml(parentId) },
    { key: 'sess:worker-1', html: 'placeholder' },
    { key: 'sess:worker-2', html: 'placeholder' },
  ];
  const sessions = [[parentId, parent], ['worker-1', failed], ['worker-2', done]];

  const grouped = context._groupWorkerUnits(units, sessions);
  assert.deepStrictEqual(Array.from(grouped.map(u => u.key)), [
    'sess:' + parentId, 'worker-toggle:' + parentId, 'sess:worker-1', 'worker-done:' + parentId,
  ], 'the failed worker stays in sight; only its done sibling folds');
  assert.match(grouped[1].html, /has-failed/);
  assert.match(grouped[1].html, /2 workers · 1 done · 1 failed/);
  assert.match(grouped[3].html, /1 done/);
});

test('a non-terminal worker whose status chip is idle counts as idle, not working', () => {
  const { context } = loadHelpers();
  const parentId = 'parent-1';
  const parent = parentSession();
  const idle = workerSession({ meta: { id: 'worker-1', parentAgentSessionId: parentId } });
  idle._status = { cls: 'idle', text: 'Idle' };
  const done = terminalWorker('worker-2', parentId);
  for (const [id, s] of [[parentId, parent], ['worker-1', idle], ['worker-2', done]]) context.state.sessions.set(id, s);
  context.state.workerExpandedParents[parentId] = true;
  const units = [
    { key: 'sess:' + parentId, html: parentUnitHtml(parentId) },
    { key: 'sess:worker-1', html: 'placeholder' },
    { key: 'sess:worker-2', html: 'placeholder' },
  ];
  const sessions = [[parentId, parent], ['worker-1', idle], ['worker-2', done]];

  const grouped = context._groupWorkerUnits(units, sessions);
  assert.match(grouped[1].html, /2 workers · 1 idle · 1 done/);
  assert.doesNotMatch(grouped[1].html, /1 working/, 'an idle turn-ended worker is never called working');
  // The idle row keeps its place as a shown row; only the done sibling folds.
  assert.ok(grouped.some(u => u.key === 'sess:worker-1'), 'the idle row stays visible');
});

test('the done-fold entry persists through _setWorkerGroupExpanded; entries for a gone parent drop', () => {
  const { context } = loadHelpers();
  context.state.sessions.set('parent-1', parentSession());
  context.state.workerExpandedParents = {
    'parent-1': true, 'done:parent-1': true,
    'gone-1': true, 'done:gone-1': true,
    '__leadless__': false, 'done:__leadless__': true,
  };

  context._setWorkerGroupExpanded('parent-1', false);

  // 'done:parent-1' survives (its own parent is live); the gone parent's pair drops; the leadless
  // group and its fold entry always stay (they are not sessions).
  assert.strictEqual(JSON.stringify(context.state.workerExpandedParents), JSON.stringify({
    'parent-1': false, 'done:parent-1': true, '__leadless__': false, 'done:__leadless__': true,
  }));
  assert.deepStrictEqual(Array.from(context.savedPrefs).pop(), ['worker_expanded_parents', context.state.workerExpandedParents]);
});

test('_collectReviewIds maps a worker reader tab to its worker id, a native tab to native:<lead>:<key>, and a live tab to nothing', () => {
  const { context } = loadHelpers();
  const reviewId = (lead, key) => `native-review:${encodeURIComponent(lead)}:${encodeURIComponent(key)}`;
  const workerTab = reviewId('worker-9', 'claude:worker-9');
  const nativeTab = reviewId('lead-3', 'claude:sub-7');
  context.CTMNativeSubagentReview = {
    tabInfo: (id) => ({
      [workerTab]: { id: workerTab, leadId: 'worker-9', key: 'claude:worker-9', source: 'worker' },
      [nativeTab]: { id: nativeTab, leadId: 'lead-3', key: 'claude:sub-7' },
    })[String(id || '')] || null,
  };

  context.state.activeTab = workerTab;
  assert.deepStrictEqual(Array.from(context._collectReviewIds()), ['worker-9']);

  context.state.activeTab = nativeTab;
  assert.deepStrictEqual(Array.from(context._collectReviewIds()), ['native:lead-3:claude:sub-7']);

  context.state.activeTab = 'live-session-1';
  assert.deepStrictEqual(Array.from(context._collectReviewIds()), [], 'a live tab is not a review reader');

  // A review reader open in a split pane is declared even when the active tab is a live session.
  context.state.activeTab = 'live-session-1';
  context.state.splitRoot = {
    type: 'split',
    children: [
      { type: 'leaf', sessionId: 'live-session-1' },
      { type: 'leaf', sessionId: nativeTab },
    ],
  };
  assert.deepStrictEqual(Array.from(context._collectReviewIds()), ['native:lead-3:claude:sub-7']);
});

// ---------------------------------------------------------------------------------------------
// A Claude or Codex native subagent renders as a row under its lead in the SAME group, toggle and
// row grammar as a delegate worker. All of the logic lives in public/js/core/worker-tree.js
// (shared with the phone); index.html only collects the per-lead rows and pushes their units.
function nativeItem(overrides = {}) {
  return {
    key: 'claude:sub-1',
    id: 'sub-1',
    provider: 'claude',
    parentId: null,
    depth: 1,
    label: 'Explore the repo',
    kind: 'Task',
    model: null,
    status: 'running',
    startedAtMs: 1,
    lastActivityMs: 2,
    ...overrides,
  };
}

function nativeLead(nativeSubagents) {
  return parentSession({ meta: { native_subagents: nativeSubagents } });
}

test('a lead with only delegate workers keeps exactly today\'s toggle text', () => {
  const { context } = loadHelpers();
  const parentId = 'parent-1';
  const workerId = 'worker-1';
  const parent = parentSession();
  const worker = workerSession();
  worker._status = { cls: 'running', text: 'Running' };
  context.state.sessions.set(parentId, parent);
  context.state.sessions.set(workerId, worker);
  const units = [
    { key: 'sess:' + parentId, html: parentUnitHtml(parentId) },
    { key: 'sess:' + workerId, html: 'placeholder' },
  ];
  const sessions = [[parentId, parent], [workerId, worker]];
  const grouped = context._groupWorkerUnits(units, sessions);
  assert.match(grouped.find(u => u.key === 'worker-toggle:' + parentId).html, /1 worker · 1 working/);
});

test('native subagents nest under their lead with the worker row grammar and an "agents" aggregate noun', () => {
  const { context } = loadHelpers();
  const leadId = 'parent-1';
  const workerId = 'worker-1';
  const lead = nativeLead({
    items: [
      nativeItem({ key: 'claude:sub-1', id: 'sub-1', depth: 1, status: 'running', label: 'Explore' }),
      nativeItem({ key: 'claude:sub-2', id: 'sub-2', depth: 2, status: 'done', model: 'claude-sonnet-5-5', label: 'Review' }),
    ],
    truncated: 0,
  });
  const worker = workerSession();
  worker._status = { cls: 'running', text: 'Running' };
  context.state.sessions.set(leadId, lead);
  context.state.sessions.set(workerId, worker);
  context.state.workerExpandedParents[leadId] = true;
  // The done native item folds behind the group's "N done" sub-toggle, so open it too.
  context.state.workerExpandedParents['done:' + leadId] = true;
  const units = [
    { key: 'sess:' + leadId, html: parentUnitHtml(leadId) },
    { key: 'sess:' + workerId, html: 'placeholder' },
  ];
  const sessions = [[leadId, lead], [workerId, worker]];

  const grouped = context._groupWorkerUnits(units, sessions);
  const toggle = grouped.find(u => u.key === 'worker-toggle:' + leadId);
  assert.ok(toggle, 'the lead still gets one toggle unit');
  assert.match(toggle.html, /3 agents · 2 working · 1 done/);

  const depth1Key = 'native:' + leadId + ':claude:sub-1';
  const depth2Key = 'native:' + leadId + ':claude:sub-2';
  const depth1 = grouped.find(u => u.key === depth1Key);
  const depth2 = grouped.find(u => u.key === depth2Key);
  assert.ok(depth1, 'the running native item renders under its lead');
  assert.ok(depth2, 'the done native item renders under its lead');
  assert.match(depth1.html, /class="session-item worker nested native"/);
  assert.match(depth1.html, /data-depth="1"/);
  assert.match(depth2.html, /data-depth="2"/);
  assert.match(depth2.html, /<span class="model-chip">claude-sonnet-5-5<\/span>/);
  assert.match(depth2.html, /Done/);
  // Every native row carries the per-row × -- hide BY KEY -- and only a RUNNING row is marked
  // live (the confirm fires for a live row alone; a done row hides without asking).
  assert.match(depth1.html, /data-native-hide="parent-1\|claude:sub-1"/);
  assert.match(depth1.html, /data-native-live="1"/);
  assert.match(depth1.html, /aria-label="Hide Explore"/);
  assert.match(depth2.html, /data-native-hide="parent-1\|claude:sub-2"/);
  assert.doesNotMatch(depth2.html, /data-native-live=/);
  // No dblclick / contextmenu verbs -- a native subagent is not a CTM session.
  assert.doesNotMatch(depth1.html, /ondblclick|oncontextmenu/);
});

test('the native row exposes dedicated viewer activation, never lead-session inline behavior', () => {
  const { context } = loadHelpers();
  const leadId = 'parent-1';
  const lead = nativeLead({ items: [nativeItem({ key: 'claude:sub-1' })], truncated: 0 });
  context.state.sessions.set(leadId, lead);
  context.state.workerExpandedParents[leadId] = true;
  context.CTMNativeSubagentReview = { isSelected: (lead, key) => lead === leadId && key === 'claude:sub-1' };
  const units = [{ key: 'sess:' + leadId, html: parentUnitHtml(leadId) }];
  const sessions = [[leadId, lead]];
  const grouped = context._groupWorkerUnits(units, sessions);
  const nativeHtml = grouped.find(u => u.key === 'native:' + leadId + ':claude:sub-1').html;
  assert.match(nativeHtml, /data-native-review-lead="parent-1"/);
  assert.match(nativeHtml, /data-native-review-key="claude:sub-1"/);
  assert.match(nativeHtml, /role="button"/);
  assert.match(nativeHtml, /tabindex="0"/);
  assert.match(nativeHtml, /class="session-item worker nested native active"/);
  assert.match(nativeHtml, /aria-current="true"/);
  assert.doesNotMatch(nativeHtml, /onclick=/);
});

// ---------------------------------------------------------------------------------------------
// Regression coverage: a lane's native subagent rows used to render under a DIFFERENT lane.
//
// On an earlier boot _groupWorkerUnits ended with the program post-pass `sidebarProgramUnits`
// (public/js/core/program-group-render.js, since deleted). For a
// `native:<lead>:<key>` unit that pass resolved the unit to its LEAD's session and then took the
// lead's own parentAgentSessionId as the row's parent -- which is the EM, never a TL -- so every
// native row fell into `leftovers` and was emitted after the program's LAST lane. The visible
// symptom: clicking a lane's "3 subagents" toggle looked dead, because its rows
// appeared under the program's last lane instead.
//
// Nesting now happens in exactly one place: _groupWorkerUnits emits each lead's toggle and kids
// immediately after that lead's own `sess:` unit, so a lane's kids always precede the next
// lane's row. These tests pin the exact key sequence, so any re-introduced reorder pass fails
// loudly rather than showing up as a dead toggle on the hub.
function programLanesFixture() {
  const program = { id: 'prg_x', role: '', label: 'p' };
  const em = parentSession({ meta: {
    id: 'em-1', title: 'prg_x EM', label: 'prg_x EM',
    program: { ...program, role: 'em' },
  } });
  const tlA = parentSession({ meta: {
    id: 'tl-a', title: 'lane a', label: 'lane a', parentAgentSessionId: 'em-1',
    program: { ...program, role: 'tl' },
    native_subagents: {
      items: [
        nativeItem({ key: 'claude:a1', id: 'a1', status: 'running', label: 'A one' }),
        nativeItem({ key: 'claude:a2', id: 'a2', status: 'running', label: 'A two' }),
        nativeItem({ key: 'claude:a3', id: 'a3', status: 'done', label: 'A three' }),
      ],
      truncated: 0,
    },
  } });
  const tlB = parentSession({ meta: {
    id: 'tl-b', title: 'lane b', label: 'lane b', parentAgentSessionId: 'em-1',
    program: { ...program, role: 'tl' },
    native_subagents: {
      items: [nativeItem({ key: 'claude:b1', id: 'b1', status: 'done', label: 'B one' })],
      truncated: 0,
    },
  } });
  return {
    units: [
      // The tree's own program unit; its html is opaque to _groupWorkerUnits and must pass through.
      { key: 'program:prg_x', html: '<div class="session-program-sep" data-program-id="prg_x"><span class="program-sep-label">p</span></div>' },
      { key: 'sess:em-1', html: parentUnitHtml('em-1') },
      { key: 'sess:tl-a', html: parentUnitHtml('tl-a') },
      { key: 'sess:tl-b', html: parentUnitHtml('tl-b') },
    ],
    sessions: [['em-1', em], ['tl-a', tlA], ['tl-b', tlB]],
  };
}

test('every lane keeps its own native subagent rows, directly under its own toggle', () => {
  const { context } = loadHelpers();
  const fixture = programLanesFixture();
  for (const [id, s] of fixture.sessions) context.state.sessions.set(id, s);
  // An explicit user toggle wins over the terminal-children default, so tl-b (whose only item is
  // done) is expanded too. The door to each lane's done natives is its own "N done" sub-toggle
  // ('done:'+lane), opened here so the folded rows are visible.
  context.state.workerExpandedParents['tl-a'] = true;
  context.state.workerExpandedParents['tl-b'] = true;
  context.state.workerExpandedParents['done:tl-a'] = true;
  context.state.workerExpandedParents['done:tl-b'] = true;

  const grouped = context._groupWorkerUnits(fixture.units, fixture.sessions);

  assert.deepStrictEqual(Array.from(grouped.map(u => u.key)), [
    'program:prg_x',
    'sess:em-1',
    'sess:tl-a',
    'worker-toggle:tl-a',
    'native:tl-a:claude:a1',
    'native:tl-a:claude:a2',
    'worker-done:tl-a',
    'native:tl-a:claude:a3',
    'sess:tl-b',
    'worker-toggle:tl-b',
    'worker-done:tl-b',
    'native:tl-b:claude:b1',
  ], 'a lane\'s native rows stay under that lane, before the next lane\'s row');
  // The program unit and the EM row are emitted untouched: nothing reorders or rewrites them.
  assert.strictEqual(grouped[0].html, fixture.units[0].html);
  assert.strictEqual(grouped[1].html, fixture.units[1].html);
  assert.strictEqual(grouped[2].html, fixture.units[2].html);
  assert.strictEqual(grouped[8].html, fixture.units[3].html);
  assert.match(grouped[3].html, /3 subagents · 2 working · 1 done/);
  assert.match(grouped[6].html, /class="worker-toggle worker-done-fold"/);
  assert.match(grouped[9].html, /1 subagent · done/);
  assert.match(grouped[4].html, /class="session-item worker nested native"/);
  assert.match(grouped[4].html, /data-native-review-lead="tl-a"/);
  assert.match(grouped[11].html, /data-native-review-lead="tl-b"/);
});

test('a collapsed lane contributes no native row anywhere, and its sibling lane is unchanged', () => {
  const expanded = loadHelpers();
  const expandedFixture = programLanesFixture();
  for (const [id, s] of expandedFixture.sessions) expanded.context.state.sessions.set(id, s);
  expanded.context.state.workerExpandedParents['tl-a'] = true;
  expanded.context.state.workerExpandedParents['tl-b'] = true;
  expanded.context.state.workerExpandedParents['done:tl-a'] = true;
  expanded.context.state.workerExpandedParents['done:tl-b'] = true;
  const baseline = expanded.context._groupWorkerUnits(expandedFixture.units, expandedFixture.sessions);

  const { context } = loadHelpers();
  const fixture = programLanesFixture();
  for (const [id, s] of fixture.sessions) context.state.sessions.set(id, s);
  context.state.workerExpandedParents['tl-a'] = false; // collapsed by the user
  context.state.workerExpandedParents['tl-b'] = true;
  context.state.workerExpandedParents['done:tl-b'] = true;
  const grouped = context._groupWorkerUnits(fixture.units, fixture.sessions);

  assert.deepStrictEqual(Array.from(grouped.map(u => u.key)), [
    'program:prg_x',
    'sess:em-1',
    'sess:tl-a',
    'worker-toggle:tl-a',
    'sess:tl-b',
    'worker-toggle:tl-b',
    'worker-done:tl-b',
    'native:tl-b:claude:b1',
  ], 'a collapsed lane hides its native rows in place -- they never move to another lane');
  assert.ok(!grouped.some(u => String(u.key).startsWith('native:tl-a:')), 'no native row of the collapsed lane survives anywhere');
  assert.match(grouped[3].html, /aria-expanded="false"/);
  // tl-b's block is byte-identical to the first lane's expanded render: one lane's collapse never touches another's.
  // (JSON.stringify + Array.from: the arrays come from the vm realm and carry its prototypes.)
  const blockOf = (list, from) => JSON.stringify(Array.from(list.slice(from).map(u => [u.key, u.html])));
  assert.strictEqual(blockOf(grouped, 4), blockOf(baseline, 8));
});

test('shared worker tree owns desktop and phone toggle/native row markup', () => {
  const { context } = loadHelpers();
  const kids = [
    { id: 'worker-1', terminal: false, failed: false, agentRole: 'worker' },
    { id: 'native-1', terminal: true, failed: false, agentRole: 'native' },
  ];
  assert.strictEqual(context.workerGroupExpanded({ lead: false }, 'lead', kids), false);
  assert.strictEqual(context.workerGroupExpanded({}, 'lead', kids), true);
  assert.match(context.workerParentToggleHtml('lead', kids, 'Lead title', false, {
    escHtml: context.escHtml, jsArg: context.escHtml, workerGroupLabel: context.workerGroupLabel,
  }), /aria-expanded="false"/);
  assert.match(context.homeWorkerToggleHtml('lead', kids, 'Lead title', true, {
    esc: context.escHtml, workerGroupLabel: context.workerGroupLabel,
  }), /data-retire-lead="lead"/);
  const phoneHtml = context.homeNativeSubagentRowHtml({ nativeOf: 'lead', item: nativeItem({
    key: 'codex:phone-child', id: 'phone-child', provider: 'codex', label: '<img src=x>', model: 'gpt-5-codex',
  }) }, { esc: context.escHtml, modelDisplayLabel: (model) => model });
  assert.match(phoneHtml, /data-native-review-lead="lead"/);
  assert.match(phoneHtml, /data-native-review-key="codex:phone-child"/);
  assert.match(phoneHtml, /&lt;img src=x&gt;/);
  assert.match(phoneHtml, /<span class="model-chip">gpt-5-codex<\/span>/);
  assert.doesNotMatch(phoneHtml, /<img src=x>/);
});

test('shared worker tree owns finished leadless selection and phone leadless section markup', () => {
  const { context } = loadHelpers();
  const sessions = new Map([
    ['lead', { meta: { id: 'lead' } }],
    ['finished-with-lead', { meta: { agentRole: 'worker', parentAgentSessionId: 'lead', workerTerminal: true } }],
    ['finished-leadless', { meta: { agentRole: 'worker', parentAgentSessionId: 'missing', workerTerminal: true } }],
    ['live-leadless', { meta: { agentRole: 'worker', parentAgentSessionId: '', workerTerminal: false } }],
  ]);
  const isWorkerSession = (session) => session?.meta?.agentRole === 'worker';
  assert.deepStrictEqual(Array.from(context.leadlessFinishedWorkerIds(sessions, isWorkerSession)), ['finished-leadless']);
  const html = context.homeLeadlessWorkersHtml({ workerPlan: { leadless: [{ id: 'finished-leadless' }] }, tokens: 'needle' },
    (key, kids, options) => `${key}|${kids[0].id}|${options.title}|${options.searchTokens}`,
    '__leadless__', 'Workers without a lead');
  assert.strictEqual(html, '<section class="section-block home-workers-leadless" data-home-section="workers-leadless">__leadless__|finished-leadless|Workers without a lead|needle</section>');
  assert.strictEqual(context.homeLeadlessWorkersHtml({ workerPlan: { leadless: [] } }, () => 'unused', '__leadless__', 'Workers without a lead'), '');
});

test('re-grouping after the lead drops an item leaves no unit with that key', () => {
  const { context } = loadHelpers();
  const leadId = 'parent-1';
  const lead = nativeLead({ items: [nativeItem({ key: 'claude:sub-1' }), nativeItem({ key: 'claude:sub-2', id: 'sub-2' })], truncated: 0 });
  context.state.sessions.set(leadId, lead);
  context.state.workerExpandedParents[leadId] = true;
  const units = [{ key: 'sess:' + leadId, html: parentUnitHtml(leadId) }];
  const sessions = [[leadId, lead]];

  const before = context._groupWorkerUnits(units, sessions);
  assert.ok(before.some(u => u.key === 'native:' + leadId + ':claude:sub-1'));
  assert.ok(before.some(u => u.key === 'native:' + leadId + ':claude:sub-2'));

  lead.meta.native_subagents = { items: [nativeItem({ key: 'claude:sub-2', id: 'sub-2' })], truncated: 0 };
  const after = context._groupWorkerUnits(units, sessions);
  assert.ok(!after.some(u => u.key === 'native:' + leadId + ':claude:sub-1'), 'the dropped item leaves no stale unit');
  assert.ok(after.some(u => u.key === 'native:' + leadId + ':claude:sub-2'));
});

test('a lead with ONLY native items reads "N subagents"', () => {
  const { context } = loadHelpers();
  const leadId = 'parent-1';
  const lead = nativeLead({ items: [nativeItem({ key: 'claude:sub-1' }), nativeItem({ key: 'claude:sub-2', id: 'sub-2', status: 'running' })], truncated: 0 });
  context.state.sessions.set(leadId, lead);
  context.state.workerExpandedParents[leadId] = true;
  const units = [{ key: 'sess:' + leadId, html: parentUnitHtml(leadId) }];
  const sessions = [[leadId, lead]];
  const grouped = context._groupWorkerUnits(units, sessions);
  const toggle = grouped.find(u => u.key === 'worker-toggle:' + leadId);
  assert.match(toggle.html, /2 subagents ·/);
});

test('a native item whose lead is not visible renders nowhere and never goes leadless', () => {
  const { context } = loadHelpers();
  const hiddenLeadId = 'parent-hidden';
  const hidden = nativeLead({ items: [nativeItem({ key: 'claude:sub-1' })], truncated: 0 });
  const other = parentSession({ meta: { id: 'other-1' } });
  context.state.sessions.set(hiddenLeadId, hidden);
  context.state.sessions.set('other-1', other);
  // The hidden lead exists in state.sessions (and in visibleSessions) but has NO unit here.
  const units = [{ key: 'sess:other-1', html: parentUnitHtml('other-1') }];
  const sessions = [['other-1', other], [hiddenLeadId, hidden]];
  const grouped = context._groupWorkerUnits(units, sessions);
  assert.ok(!grouped.some(u => String(u.key).startsWith('native:')), 'no native unit without a visible lead');
  // __leadless__ is a top-level `const` in worker-tree.js, so it is NOT a vm context property
  // (only function declarations are) -- use the literal rather than context.WORKER_LEADLESS_KEY.
  assert.ok(!grouped.some(u => u.key === 'worker-toggle:__leadless__'), 'a native row never joins the leadless group');
  assert.deepStrictEqual(grouped.map(u => u.key), ['sess:other-1']);
});

test('every dynamic string in a native row is escHtml\'d', () => {
  const { context } = loadHelpers();
  const leadId = 'parent-1';
  const lead = nativeLead({
    items: [nativeItem({ key: 'claude:sub-1', label: '<img src=x onerror=1>', model: '<b>m</b>' })],
    truncated: 0,
  });
  context.state.sessions.set(leadId, lead);
  context.state.workerExpandedParents[leadId] = true;
  const units = [{ key: 'sess:' + leadId, html: parentUnitHtml(leadId) }];
  const sessions = [[leadId, lead]];
  const grouped = context._groupWorkerUnits(units, sessions);
  const nativeHtml = grouped.find(u => u.key === 'native:' + leadId + ':claude:sub-1').html;
  assert.match(nativeHtml, /&lt;img/);
  assert.doesNotMatch(nativeHtml, /<img/);
  assert.match(nativeHtml, /&lt;b&gt;m&lt;\/b&gt;/);
});

// --- pure worker-tree unit cases for the new names --------------------------------------------------

test('nativeSubagentRows / nativeSubagentStatus / nativeSubagentRowHtml are pure and total', () => {
  const { context } = loadHelpers();
  // Values built inside the vm realm carry that realm's prototypes, so compare structurally.
  const json = (v) => JSON.stringify(v);
  assert.strictEqual(json(context.nativeSubagentRows('lead', null)), '[]');
  assert.strictEqual(json(context.nativeSubagentRows('lead', { items: 'nope' })), '[]');

  const rows = context.nativeSubagentRows('lead', { items: [
    nativeItem({ key: 'claude:a', status: 'running' }),
    nativeItem({ key: 'codex:b', id: 'b', provider: 'codex', status: 'failed' }),
    nativeItem({ key: 'claude:c', id: 'c', status: 'unknown' }),
  ] });
  assert.strictEqual(json(rows.map(r => r.id)), json(['native:lead:claude:a', 'native:lead:codex:b', 'native:lead:claude:c']));
  assert.strictEqual(rows[0].agentRole, 'native');
  assert.strictEqual(rows[0].parentId, 'lead');
  assert.strictEqual(rows[0].nativeOf, 'lead');
  assert.strictEqual(json(rows.map(r => [r.terminal, r.failed])), json([[false, false], [true, true], [false, false]]));

  assert.strictEqual(json(context.nativeSubagentStatus('done')), json({ cls: 'exited', text: 'Done' }));
  assert.strictEqual(json(context.nativeSubagentStatus('running')), json({ cls: 'running', text: 'Running' }));
  assert.strictEqual(json(context.nativeSubagentStatus('bogus')), json({ cls: 'idle', text: 'Unknown', unknown: true }));

  const html = context.nativeSubagentRowHtml(rows[0], {
    escHtml: context.escHtml,
    providerIconSvg: () => '<svg class="provider-icon"></svg>',
    statusTagClasses: context.statusTagClasses,
    isNativeActive: () => true,
  });
  assert.match(html, /class="session-item worker nested native active"/);
  assert.match(html, /aria-current="true"/);
  assert.match(html, /data-native-key="claude:a"/);
  assert.match(html, /status-tag running/);
});

test('groupWorkerRows drops an invisible native row, never rendering it leadless', () => {
  const { context } = loadHelpers();
  const native = { id: 'native:lead:claude:a', agentRole: 'native', parentId: 'lead', terminal: false, failed: false };
  const visible = context.groupWorkerRows([native], new Set(['lead']));
  assert.strictEqual(visible.nestedByParent.get('lead').length, 1);
  assert.strictEqual(visible.nestedByParent.get('lead')[0], native);
  assert.strictEqual(visible.leadless.length, 0);

  const hidden = context.groupWorkerRows([native], new Set(['other']));
  assert.strictEqual(hidden.nestedByParent.size, 0);
  assert.strictEqual(hidden.leadless.length, 0);
  assert.strictEqual(hidden.plain.length, 0);
});

// The viewer's openWorker() predicate is the gate between "activate this session" (xterm) and
// "open the read-only transcript tab". It is the server's own meta stamp — never a client
// `_exited` guess — so it must be a pure no-op for every row the server has not marked terminal.
const reviewModulePath = path.join(__dirname, '..', 'public', 'js', 'native-subagent-review.js');

function fakeReviewNode(tag) {
  const node = {
    tagName: String(tag || '').toUpperCase(),
    className: '', textContent: '', type: '', id: '', hidden: false,
    dataset: {}, attributes: {}, children: [],
    classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
    append(...kids) { node.children.push(...kids); },
    appendChild(kid) { node.children.push(kid); return kid; },
    replaceChildren(...kids) { node.children = kids; },
    setAttribute(name, value) { node.attributes[name] = String(value); },
    getAttribute(name) { return Object.prototype.hasOwnProperty.call(node.attributes, name) ? node.attributes[name] : null; },
    removeAttribute(name) { delete node.attributes[name]; },
    addEventListener() {}, removeEventListener() {}, focus() {}, remove() {},
    querySelector() { return null; }, querySelectorAll() { return []; },
    matches() { return false; }, closest() { return null; },
  };
  return node;
}

// Runs public/js/native-subagent-review.js in a vm with a minimal desktop shell
// (desktopHost present → the module takes its desktop branch). window === the vm global,
// mirroring the browser where the module reads window._ctmState / window.CTMRootPrivateAccess.
function loadReviewModule() {
  const source = fs.readFileSync(reviewModulePath, 'utf8');
  const pane = fakeReviewNode('section');
  const context = {
    console, setTimeout, clearTimeout, AbortController, Headers: class {},
    fetch: async () => ({ ok: true, status: 200, json: async () => ({}) }),
    document: {
      getElementById: (id) => (id === 'native-subagent-review-pane' ? pane : null),
      createElement: (tag) => fakeReviewNode(tag),
      addEventListener() {}, querySelectorAll: () => [], activeElement: null,
    },
  };
  context.window = context;
  context.CTMRootPrivateAccess = null;
  context._ctmState = { sessions: new Map(), tabOrder: [], activeTab: null };
  context.rendered = 0;
  context.renderTabs = () => { context.rendered += 1; };
  context.activated = [];
  context.activateTab = (id) => context.activated.push(id);
  vm.createContext(context);
  vm.runInContext(source, context, { filename: 'public/js/native-subagent-review.js' });
  return context;
}

function grantReviewAccess(context) {
  const lease = {};
  context.CTMRootPrivateAccess = {
    capture: () => lease,
    isCurrent: (value) => value === lease,
    verifyCurrent: async (value) => value === lease,
    registerDisposer: () => true,
  };
  return lease;
}

test('openWorker is a no-op for a live worker, a non-worker and an unknown id', () => {
  const context = loadReviewModule();
  const review = context.CTMNativeSubagentReview;
  grantReviewAccess(context);
  context._clientAgentTypeForSession = (session) => session?.meta?.agentType || 'shell';
  context.activeSessionDisplayLabel = (session, id) => session?.meta?.label || id;
  context._ctmState.sessions.set('w-live', {
    id: 'w-live', meta: { id: 'w-live', label: 'Live worker', agentRole: 'worker', workerTerminal: false, agentType: 'claude' },
  });
  context._ctmState.sessions.set('w-snake-live', {
    id: 'w-snake-live', meta: { id: 'w-snake-live', label: 'Snake worker', agent_role: 'worker', agentType: 'claude' },
  });
  context._ctmState.sessions.set('plain', {
    id: 'plain', meta: { id: 'plain', label: 'Ordinary session', agentType: 'claude' },
  });
  context._ctmState.tabOrder = ['w-live', 'plain'];
  review.bindDesktop();

  assert.strictEqual(review.openWorker('w-live'), false, 'a live worker keeps its terminal');
  assert.strictEqual(review.openWorker('w-snake-live'), false, 'a worker role without workerTerminal is not exited');
  assert.strictEqual(review.openWorker('plain'), false, 'a non-worker session keeps its terminal');
  assert.strictEqual(review.openWorker('missing'), false, 'an unknown id is not a worker');
  assert.strictEqual(review.openWorker(''), false, 'an empty id is not a worker');
  // tabIds() builds its array inside the vm realm, so spread it before comparing prototypes.
  assert.deepStrictEqual([...review.tabIds()], [], 'no tab is registered for a refused activation');
  assert.deepStrictEqual(context.activated, [], 'no tab is activated for a refused activation');
  assert.deepStrictEqual(context._ctmState.tabOrder, ['w-live', 'plain'], 'tabOrder is untouched');
});

test('a terminal worker registers its worker-source review tab at the worker row index', () => {
  const context = loadReviewModule();
  const review = context.CTMNativeSubagentReview;
  grantReviewAccess(context);
  context._clientAgentTypeForSession = (session) => session?.meta?.agentType || 'shell';
  context.activeSessionDisplayLabel = (session, id) => session?.meta?.label || id;
  context._ctmState.sessions.set('w-done', {
    id: 'w-done',
    meta: {
      id: 'w-done', label: 'Exited review worker', agentRole: 'worker', workerTerminal: true,
      agentType: 'claude', parentAgentSessionId: 'lead-1', model_selected: 'claude-sonnet-5',
    },
  });
  context._ctmState.tabOrder = ['lead-1', 'w-done', 'other'];
  context._ctmState.activeTab = 'w-done';
  review.bindDesktop();

  assert.strictEqual(review.openWorker('w-done'), true, 'a terminal routed worker opens the viewer');
  const ids = review.tabIds();
  assert.strictEqual(ids.length, 1, 'exactly one review tab is registered');
  const tabId = ids[0];
  assert.strictEqual(tabId, 'native-review:w-done:claude%3Aw-done');
  const tab = review.tabInfo(tabId);
  assert.strictEqual(tab.source, 'worker', 'the tab is worker-source, so requestPage hits the worker endpoint');
  assert.strictEqual(tab.leadId, 'w-done', 'a worker is its own lead (child.leadId === workerId)');
  assert.strictEqual(tab.key, 'claude:w-done', 'key = provider + ":" + worker id');
  assert.strictEqual(tab.parentId, 'lead-1', 'parentId is the worker row\'s parent');
  assert.strictEqual(tab.child.label, 'Exited review worker');
  assert.strictEqual(tab.child.model, 'claude-sonnet-5');
  assert.strictEqual(tab.child.status, 'Exited');
  assert.strictEqual(tab.child.provider, 'claude');
  assert.deepStrictEqual(context._ctmState.tabOrder, ['lead-1', tabId, 'other'], 'the review tab takes the worker row index');
  assert.deepStrictEqual(context.activated, [tabId], 'the review tab is activated');
  assert.ok(context.rendered >= 1, 'the tab bar re-renders');
});

test('snake_case server meta (agent_role/parent_agent_session_id/model_id) opens and appends', () => {
  const context = loadReviewModule();
  const review = context.CTMNativeSubagentReview;
  grantReviewAccess(context);
  context._clientAgentTypeForSession = (session) => session?.meta?.agentType || 'shell';
  context.activeSessionDisplayLabel = (session, id) => session?.meta?.label || id;
  context._ctmState.sessions.set('w-done2', {
    id: 'w-done2',
    meta: {
      id: 'w-done2', label: 'Codex worker', agent_role: 'worker', workerTerminal: true,
      agentType: 'codex', parent_agent_session_id: 'lead-2', model_id: 'gpt-5-codex',
    },
  });
  context._ctmState.tabOrder = ['lead-2'];
  review.bindDesktop();

  assert.strictEqual(review.openWorker('w-done2'), true);
  const tabId = review.tabIds()[0];
  const tab = review.tabInfo(tabId);
  assert.strictEqual(tabId, 'native-review:w-done2:codex%3Aw-done2');
  assert.strictEqual(tab.child.provider, 'codex');
  assert.strictEqual(tab.child.model, 'gpt-5-codex');
  assert.strictEqual(tab.parentId, 'lead-2');
  assert.deepStrictEqual(context._ctmState.tabOrder, ['lead-2', tabId], 'an absent worker row appends the review tab');
});

test('workerGroupLabel noun depends on the native/worker mix, aggregate text unchanged', () => {
  const { context } = loadHelpers();
  const w = (terminal, failed = false) => ({ agentRole: 'worker', terminal, failed });
  const n = (terminal, failed = false) => ({ agentRole: 'native', terminal, failed });
  assert.strictEqual(context.workerGroupLabel([w(false)]), '1 worker · 1 working');
  assert.strictEqual(context.workerGroupLabel([n(false)]), '1 subagent · 1 working');
  assert.strictEqual(context.workerGroupLabel([n(false), n(true)]), '2 subagents · 1 working · 1 done');
  assert.strictEqual(context.workerGroupLabel([w(false), n(true)]), '2 agents · 1 working · 1 done');
  assert.strictEqual(context.workerGroupLabel([w(true), w(true)]), '2 workers · done');
});


/* ------------------------------------------------------------------ *
 * A ROUTED worker that ran off the delegate pick says so on its chip, in the SAME amber pattern
 * the native rows use. The
 * decision rides the worker's payload as `meta.worker_route_decision`
 * ({source, basis, reason, champion_model}); the lead's applied pick is the fallback when an older
 * row recorded no champion.
 * ------------------------------------------------------------------ */

const OFF_PICK_PICK = 'deepseek-v4p1-flash';
const OFF_PICK_MODEL = 'glm-5-3';

function routedWorker(decision, extraMeta = {}) {
  return workerSession({ meta: { model_selected: OFF_PICK_MODEL, worker_route_decision: decision, ...extraMeta } });
}

test('each basis renders the amber chip with its own plain sentence (title AND aria-label)', () => {
  const { context } = loadHelpers();
  const cases = [
    ['owner_words', 'you asked for it.'],
    ['ruling', 'your program ruling.'],
    ['champion_unservable', 'the pick could not run.'],
  ];
  for (const [basis, sentence] of cases) {
    const html = context._workerRowHtml('w-off', routedWorker({ source: 'override', basis, reason: 'ignored when a basis is known', champion_model: OFF_PICK_PICK }), parentSession(), true, 1);
    const title = `Ran on ${OFF_PICK_MODEL}, not your delegate pick ${OFF_PICK_PICK}: ${sentence}`;
    assert.match(html, /<span class="model-chip model-chip--off-pick" title="[^"]*" aria-label="[^"]*">glm-5-3<\/span>/);
    assert.ok(html.includes(`title="${title}"`), `title for ${basis}: ${html}`);
    assert.ok(html.includes(`aria-label="${title}"`), `aria-label for ${basis}: ${html}`);
  }
});

test('no basis falls back to the lead\'s own reason, clipped at 120 chars plus an ellipsis', () => {
  const { context } = loadHelpers();
  const long = 'x'.repeat(150);
  const html = context._workerRowHtml('w-off', routedWorker({ source: 'override', basis: null, reason: long, champion_model: OFF_PICK_PICK }), parentSession(), true, 1);
  const expect = `Ran on ${OFF_PICK_MODEL}, not your delegate pick ${OFF_PICK_PICK}. The lead chose it: &quot;${'x'.repeat(120)}…&quot;`;
  assert.ok(html.includes(`title="${expect}"`), `clipped reason title: ${html}`);
  assert.ok(!html.includes('x'.repeat(121)), 'no more than 120 reason chars are kept');
  assert.match(html, /class="model-chip model-chip--off-pick"/);

  // A 120-char reason is kept whole (no ellipsis), and an empty one drops the clause entirely.
  const exact = context._workerRowHtml('w-off', routedWorker({ source: 'override', reason: 'y'.repeat(120), champion_model: OFF_PICK_PICK }), parentSession(), true, 1);
  assert.ok(exact.includes(`&quot;${'y'.repeat(120)}&quot;`));
  assert.ok(!exact.includes('…'));
  const empty = context._workerRowHtml('w-off', routedWorker({ source: 'override', reason: '', champion_model: OFF_PICK_PICK }), parentSession(), true, 1);
  assert.ok(empty.includes(`title="Ran on ${OFF_PICK_MODEL}, not your delegate pick ${OFF_PICK_PICK}."`), empty);
  assert.ok(!empty.includes('The lead chose it'));
});

test('with no champion recorded the lead\'s applied pick is the comparison (meta.subagent_pick / native frame)', () => {
  const { context } = loadHelpers();
  const decision = { source: 'override', basis: null, reason: 'the lead decided' };
  const viaLaunchPick = context._workerRowHtml('w-off', routedWorker(decision), parentSession({ meta: { subagent_pick: { kind: 'routed', model: OFF_PICK_PICK } } }), true, 1);
  assert.ok(viaLaunchPick.includes(`not your delegate pick ${OFF_PICK_PICK}. The lead chose it:`), viaLaunchPick);
  const viaNativeFrame = context._workerRowHtml('w-off', routedWorker(decision), parentSession({ meta: { native_subagents: { pick: { kind: 'routed', model: 'claude-opus-5-5' } } } }), true, 1);
  assert.ok(viaNativeFrame.includes('not your delegate pick claude-opus-5-5'), viaNativeFrame);
  // A non-routed pick (a native-only frame with no routed pick) is not a delegate pick at all.
  const noPick = context._workerRowHtml('w-off', routedWorker(decision), parentSession({ meta: { subagent_pick: { kind: 'native', model: OFF_PICK_PICK } } }), true, 1);
  assert.match(noPick, /<span class="model-chip">glm-5-3<\/span>/);
});

test('the chip is byte-identical to today for every row that is not off-pick', () => {
  const { context } = loadHelpers();
  const plain = '<span class="model-chip">' + OFF_PICK_MODEL + '</span>';
  const pickMeta = { meta: { subagent_pick: { kind: 'routed', model: OFF_PICK_PICK } } };
  const rows = {
    'champion source': [routedWorker({ source: 'champion', reason: '', champion_model: OFF_PICK_PICK }), pickMeta],
    'override that served the pick': [routedWorker({ source: 'override', reason: 'x', champion_model: OFF_PICK_MODEL }), pickMeta],
    // An override with no recorded pick AND no applied pick to compare against cannot be called
    // off-pick: the chip stays exactly as it is today.
    'override with no pick to compare': [routedWorker({ source: 'override', reason: 'x', champion_model: '' }), {}],
    'no decision at all (older row)': [workerSession({ meta: { model_selected: OFF_PICK_MODEL } }), pickMeta],
    'malformed decision': [routedWorker('nope'), pickMeta],
  };
  for (const [name, [session, leadOverrides]] of Object.entries(rows)) {
    const html = context._workerRowHtml('w', session, parentSession(leadOverrides), true, 1);
    assert.ok(html.includes(plain), `${name} must keep the plain chip: ${html}`);
    assert.ok(!html.includes('model-chip--off-pick'), name);
    assert.ok(!html.includes('aria-label="Ran on'), name);
  }
});

test('the chip title is HTML-escaped (hostile model ids cannot break the attribute)', () => {
  const { context } = loadHelpers();
  const html = context._workerRowHtml('w', routedWorker({ source: 'override', reason: 'x', champion_model: 'a"<b>' }), parentSession(), true, 1);
  assert.ok(html.includes('not your delegate pick a&quot;&lt;b&gt;'), html);
  assert.ok(!html.includes('<b>'), 'no raw markup from a hostile pick');
  // The plain chip's escaping is unchanged (the shared helper is the only thing that decides the attrs).
  const plain = context._workerRowHtml('w', workerSession({ meta: { model_selected: 'a"<b>' } }), parentSession(), true, 1);
  assert.ok(plain.includes('<span class="model-chip">a&quot;&lt;b&gt;</span>'), plain);
});

test('the phone card chip reads the same decision field, so the two screens cannot drift', () => {
  const html = fs.readFileSync(indexHtmlPath, 'utf8');
  assert.match(html, /routedWorkerModelChipAttrs\(s && s\.meta && s\.meta\.worker_route_decision, parentSession && parentSession\.meta, modelChip, escHtml\)/, 'the desktop row passes the decision, the lead meta and the raw chip text');
  const appJs = fs.readFileSync(path.join(__dirname, '..', 'public', 'm', 'app.js'), 'utf8');
  const cardModelChipSrc = extractFunctionSource(appJs, 'cardModelChip', { kind: 'function' }).text;
  const sharedCalls = cardModelChipSrc.match(/routedWorkerModelChipAttrs\(routeDecision, null, card && card\.model, esc\)/g) || [];
  assert.strictEqual(sharedCalls.length, 2, 'both phone chip return paths go through the shared helper');

  const context = { window: {}, esc: (v) => String(v == null ? '' : v).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])), modelDisplayLabel: (m) => m };
  vm.createContext(context);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'core', 'worker-tree.js'), 'utf8'), context, { filename: 'public/js/core/worker-tree.js' });
  vm.runInContext(`${cardModelChipSrc}\n;globalThis.__chip = cardModelChip;`, context);
  const chip = context.__chip;
  const decision = { source: 'override', basis: 'owner_words', reason: '', champion_model: OFF_PICK_PICK };
  assert.strictEqual(chip({ model: OFF_PICK_MODEL, worker_route_decision: decision }), `<span class="model-chip model-chip--off-pick" title="Ran on ${OFF_PICK_MODEL}, not your delegate pick ${OFF_PICK_PICK}: you asked for it." aria-label="Ran on ${OFF_PICK_MODEL}, not your delegate pick ${OFF_PICK_PICK}: you asked for it.">glm-5-3</span>`);
  assert.strictEqual(chip({ model: OFF_PICK_MODEL }), '<span class="model-chip">glm-5-3</span>');
  // The shared presenter's display label is the chip TEXT; the comparison stays on the raw model.
  context.window.CTMCodingModelPresentation = { cardModelLabel: () => 'GLM 5.3' };
  assert.strictEqual(chip({ model: OFF_PICK_MODEL, worker_route_decision: decision }), `<span class="model-chip model-chip--off-pick" title="Ran on ${OFF_PICK_MODEL}, not your delegate pick ${OFF_PICK_PICK}: you asked for it." aria-label="Ran on ${OFF_PICK_MODEL}, not your delegate pick ${OFF_PICK_PICK}: you asked for it.">GLM 5.3</span>`);
});

// @test-inputs: ../../../public/js/core/session-selectors.js ../../../public/js/terminal/revived-chip.js
'use strict';
const S = require('../state');
const createRoot = require('./01-create-root');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');



// --- Task 2: client server-phase copy hygiene + restore
// replies as phase updates ---------------------------------------------------------------

// Extracts an if (...) { ... } [else { ... }] statement by brace-depth matching, starting
// at `startNeedle` (which must include the opening "if (" through its "{").
function ifElseBlockSourceFrom(source, startNeedle) {
  const start = source.indexOf(startNeedle);
  assert.ok(start >= 0, `${startNeedle} is missing`);
  const brace = source.indexOf('{', start);
  let depth = 0;
  let end = -1;
  for (let index = brace; index < source.length; index += 1) {
    if (source[index] === '{') depth += 1;
    else if (source[index] === '}' && --depth === 0) { end = index; break; }
  }
  assert.ok(end >= 0, `unterminated block for ${startNeedle}`);
  const elseMatch = /^\s*else\s*\{/.exec(source.slice(end + 1, end + 40));
  if (elseMatch) {
    const elseBraceStart = end + 1 + elseMatch[0].indexOf('{');
    let elseDepth = 0;
    for (let index = elseBraceStart; index < source.length; index += 1) {
      if (source[index] === '{') elseDepth += 1;
      else if (source[index] === '}' && --elseDepth === 0) { end = index; break; }
    }
  }
  return source.slice(start, end + 1);
}

// Extracts an arrow-function block assigned via `header` (header must end in "{"), by
// brace-depth matching from that opening brace.
function arrowBlockSourceFrom(source, header) {
  const start = source.indexOf(header);
  assert.ok(start >= 0, `${header} is missing`);
  assert.equal(source[start + header.length - 1], '{');
  const brace = start + header.length - 1;
  let depth = 0;
  for (let index = brace; index < source.length; index += 1) {
    if (source[index] === '{') depth += 1;
    else if (source[index] === '}' && --depth === 0) return source.slice(start, index + 1);
  }
  throw new Error(`unterminated ${header}`);
}

// The five _serverPhase* copy fields are replaced by ONE verdict row (_statusRow).
function loadApplyStatusRow(extraContext = {}) {
  const selectors = fs.readFileSync(path.join(S.__dirname, '..', 'public', 'js', 'core', 'session-selectors.js'), 'utf8');
  const context = { Date, clearTimeout, setTimeout, ...extraContext };
  vm.createContext(context);
  vm.runInContext(`${selectors}\n${createRoot.functionSource('_clearServerPhaseCopy')}\nthis.applyStatusRow = applyStatusRow; this.clear = _clearServerPhaseCopy;`, context);
  return context;
}

function executeSessionsListStatusMerge(existing, sess) {
  const statusRuntime = loadApplyStatusRow();
  const titleMirrorCalls = [];
  const state = { sessions: new Map([[sess.id, existing]]), _socketGeneration: 0 };
  const context = vm.createContext({
    state, sess,
    applyStatusRow: statusRuntime.applyStatusRow,
    _clearServerPhaseCopy: statusRuntime.clear,
    _clientTimeMs(value, fallback = 0) {
      const parsed = Number(value);
      return Number.isFinite(parsed) && parsed !== 0 ? parsed : fallback;
    },
    _hydrateActiveSessionTitleMetadata: () => {},
    _recentSessionForTabId: () => null,
    _applyTitleMirrorFromSessionRow: (...args) => titleMirrorCalls.push(args),
    window: { _terminalBootstrapClient: { cancel: () => {} }, CTMSessionListDelta: require('../../../public/js/core/session-list-delta-client.js') },
    _getSessionSurfaceRuntime: () => ({ markLive: () => {} }),
  });
  const list = S.functionSpans(S.html).find(span => span.name === 'onSessionsList');
  assert.ok(list, 'onSessionsList must be extractable from the dashboard client source');
  const capture = createRoot.sourceBetween(
    list.text,
    'const incomingLiveStatus = sess && sess.liveStatus;',
    '    if (sess && sess.label) {',
  );
  const merge = createRoot.sourceBetween(
    list.text,
    'const hadStampedVerdict = statusMetaBeforeHydration?.hasStampedVerdict === true;',
    '// Restore flags own the local resume UI only;',
  );
  vm.runInContext(
    `${capture}\n`
      + 'this.statusMetaBeforeHydration = statusMetaBeforeHydration;\n'
      + 'const existing = state.sessions.get(sess.id);\n'
      + `${createRoot.functionSource('normalizeLiveSessionStatus')}\n`
      + `${merge}\n`
      + 'this.acceptedStatusVerdict = acceptedStatusVerdict;',
    context,
  );
  return { context, titleMirrorCalls };
}

function stubSessionPhase() {
  return require('../../../public/js/session-phase');
}

// ---------------------------------------------------------------------------
// Revived chip truth: the chip lives inside its own session pane, can be dismissed (remembered per
// id+interruption.at) and clears when the session works again.
// ---------------------------------------------------------------------------
function makeRevivedChipFakeRoot({ storage, storageThrows } = {}) {
  const byId = new Map();
  const mk = (tag) => {
    const el = {
      tag, children: [], parentNode: null, style: {}, attrs: {}, id: '', className: '', textContent: '',
      setAttribute(k, v) { this.attrs[k] = v; },
      appendChild(c) { c.parentNode = this; this.children.push(c); if (c.id) byId.set(c.id, c); return c; },
      removeChild(c) { this.children = this.children.filter((x) => x !== c); c.parentNode = null; if (c.id) byId.delete(c.id); return c; },
      querySelector(sel) {
        const cls = sel.replace(/^:scope\s*>\s*\./, '').replace(/^\./, '');
        const find = (n) => { for (const c of n.children) { if ((c.className || '').split(' ').includes(cls)) return c; const r = find(c); if (r) return r; } return null; };
        return find(this);
      },
    };
    return el;
  };
  const body = mk('body');
  const document = {
    body,
    createElement: mk,
    getElementById: (id) => byId.get(id) || null,
  };
  const addPane = (id) => { const p = mk('div'); p.id = 'term-' + id; byId.set(p.id, p); return p; };
  const store = storage || new Map();
  const localStorage = storageThrows
    ? { getItem() { throw new Error('denied'); }, setItem() { throw new Error('denied'); } }
    : { getItem: (k) => (store.has(k) ? store.get(k) : null), setItem: (k, v) => { store.set(k, String(v)); } };
  return { root: { document, localStorage }, addPane, body, store };
}
function loadFreshRevivedChip(root) {
  const p = S.__require.resolve('../public/js/terminal/revived-chip');
  delete S.__require.cache[p];
  const factory = fs.readFileSync(p, 'utf8');
  const sandbox = { module: { exports: {} }, window: root };
  vm.runInNewContext(factory.replace("typeof window !== 'undefined' ? window : null", 'window'), sandbox);
  return sandbox.module.exports;
}

// A2-UI1 completion-return defect: an upload-cancel dismissal must hand its caller the ACTUAL
// DELETE cleanup completion, not a literal acceptance boolean.
// The regression discarded `_terminalRemoveDraftAttachment(...)`'s promise (`void ...`) and
// returned `true`, and `_terminalDismissAttachment` forwarded that literal,
// so the keyboard caller's `Promise.resolve(dismissed).then(focus...)` can move focus before the
// DELETE has settled. These tests drive the REAL cancel entry point over the real RootDraftLifetime.
function addCancelableDraftRow(h, { clientId = 'client-cancel', attachmentId = '', status = 'uploading' } = {}) {
  const row = S.TerminalAttachmentDraft.addUploading(h.contextA.draft, {
    clientId, attachmentId, etag: attachmentId ? 'etag-cancel' : '', mode: 'path', previewUrl: '/preview-cancel',
  });
  // `materializing` has no client-side transition (it only arrives through server-snapshot
  // hydration), so it is applied directly here; the cancel guard reads exactly this status.
  row.status = status;
  const controller = new AbortController();
  row._uploadAbortController = controller;
  return { row, uploadSignal: controller.signal };
}

// Wraps the real removal ONLY to capture its exact returned promise; the behavior is unchanged.
function captureRemovalPromise(h) {
  const original = h.browser._terminalRemoveDraftAttachment;
  const capture = { calls: 0, promise: null };
  h.browser._terminalRemoveDraftAttachment = (...args) => {
    capture.calls += 1;
    capture.promise = original(...args);
    return capture.promise;
  };
  return capture;
}

// Joins every promise a held fixture produced so a failed assertion never leaves one un-awaited.
function joinHeldPromises(...values) {
  return Promise.all(values
    .filter(value => value !== undefined && value !== null)
    .map(value => Promise.resolve(value)));
}

// The client's own close wins over any sessions list that was already in
// flight. The REAL killSession/_killTabSilent, onSessionsList, onExit and the WebSocket
// `case 'error':` block run in one vm context over a shared `state`, so what is asserted is the
// production wiring rather than a model of it.
function loadPendingCloseClient() {
  const toasts = [];
  const sent = [];
  const ensureCalls = [];
  const context = {
    console: { error() {}, warn() {}, log() {} },
    toast: (message, options) => toasts.push({ message, options }),
    send: (message) => sent.push(message),
    confirm: () => true,
    window: {},
    _hideTabContextMenu: () => {},
    _clearTerminalRecoveryProtocolResources: () => {},
    _terminalReleaseSessionAttachmentSources: () => {},
    _disposeTerminalRenderer: () => {},
    _disposeUnifiedScrollbarForContainer: () => {},
    _getSessionSurfaceRuntime: () => ({ remove() {} }),
    _disposeMemdaSessionController: () => {},
    _presentationStore: { removeSession() {} },
    _sessionIsNativeMemda: () => false,
    // Recording no-op: proves whether the list tried to create a stub for a pending id.
    _ensureTerminalSessionClientShape: (id) => { ensureCalls.push(id); },
    _reconcileSessionListTabOwnership: () => new Set(),
    _tryActivateRestoreTargetFromPartialList: () => false, // only reached by the restoring-list step
    _parseHashRoute: () => ({ params: {} }),
    saveTabOrder: () => {},
    renderTabs: () => {},
    renderSessionList: () => {},
    refreshRecentActiveSessionBadges: () => {},
    activateTab: () => {},
    showStandupDashboard: () => {},
    state: {
      sessions: new Map(),
      tabOrder: [],
      activeTab: null,
      pendingCloseIds: new Map(),
    },
  };
  vm.createContext(context);
  const list = S.functionSpans(S.html).find(span => span.name === 'onSessionsList');
  assert.ok(list, 'onSessionsList must be extractable from the dashboard client source');
  const errorCase = createRoot.sourceBetween(S.html, "    case 'error': {", "    case 'analysis-progress':");
  vm.runInContext([
    createRoot.functionSource('killSession'),
    createRoot.functionSource('_killTabSilent'),
    createRoot.functionSource('onExit'),
    `${list.text}\nthis.applyList = onSessionsList;`,
    'this.killSession = killSession; this.killTabSilent = _killTabSilent; this.onExit = onExit;',
    `this.dispatchError = function (msg) { switch (msg.type) { ${errorCase} } };`,
  ].join('\n'), context);
  return { context, toasts, sent, ensureCalls };
}
exports.ifElseBlockSourceFrom = ifElseBlockSourceFrom;
exports.arrowBlockSourceFrom = arrowBlockSourceFrom;
exports.loadApplyStatusRow = loadApplyStatusRow;
exports.executeSessionsListStatusMerge = executeSessionsListStatusMerge;
exports.stubSessionPhase = stubSessionPhase;
exports.makeRevivedChipFakeRoot = makeRevivedChipFakeRoot;
exports.loadFreshRevivedChip = loadFreshRevivedChip;
exports.addCancelableDraftRow = addCancelableDraftRow;
exports.captureRemovalPromise = captureRemovalPromise;
exports.joinHeldPromises = joinHeldPromises;
exports.loadPendingCloseClient = loadPendingCloseClient;

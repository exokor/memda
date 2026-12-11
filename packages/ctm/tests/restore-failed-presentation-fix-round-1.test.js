'use strict';

// Restart/resume false-failure and the single loading surface. Covers
// three behaviours:
//
// (1) restore_retries_exhausted is a CLIENT-owned block (the server has no concept of
//   it). A routine sessions-list tick reporting resumeBlocked:false must never wipe the card; it
//   is only cleared by an explicit "Retry now" or a genuine restore attempt starting.
// (2) _setLoadingOverlayLabel must never clobber the resume-blocked/exhausted card's
//   text -- it shares the exact `.snapshot-loading-text` DOM node.
// (3) a retryable failure has no mount authority unless it presents itself exactly like
//   a genuine server "starting" notice (_restoreDeferredStarting/_setSessionRestoreUiState/
//   _applyServerRestoreStartingPhase); the chip-only path needs the retry narration routed
//   into the chip text; the degrade tick must never dismiss mid-retry.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { readDashboardClientSource } = require('./helpers/dashboard-client-source');
const { extractFunctionSource } = require('./helpers/source-slice');
const ResumeState = require('../public/js/resume-state.js');

const root = path.join(__dirname, '..');
const rawHtml = fs.readFileSync(path.join(root, 'public', 'index.html'), 'utf8');
const html = readDashboardClientSource(root);
const runtime20 = fs.readFileSync(path.join(root, 'public', 'js', 'terminal', 'runtime-20.js'), 'utf8');
const sessionCommandsSrc = fs.readFileSync(path.join(root, 'public', 'js', 'core', 'session-commands.js'), 'utf8');

function fnFrom(source, name) {
  return extractFunctionSource(source, name, { kind: 'function' }).text;
}
function fn(name) { return fnFrom(html, name); }

// RESUME_BLOCKED_COPY moved out of
// public/index.html into public/js/terminal/runtime-22.js (index.html is at its file-size ceiling).
// readDashboardClientSource() inlines the runtime-*.js modules, so the composed dashboard source is
// where the whole table now lives; RAW index.html still owns RESUME_BLOCKED_COPY_EXHAUSTED_CODES.
function constStatement(name) {
  const start = html.indexOf(`const ${name} = `);
  assert.ok(start >= 0, `${name} is missing`);
  let depth = 0;
  for (let index = start; index < html.length; index += 1) {
    const ch = html[index];
    if (ch === '(' || ch === '[' || ch === '{') depth += 1;
    else if (ch === ')' || ch === ']' || ch === '}') depth -= 1;
    else if (ch === ';' && depth === 0) return html.slice(start, index + 1);
  }
  throw new Error(`unterminated const ${name}`);
}

function makeEl(tag) {
  const el = {
    tagName: tag, className: '', textContent: '', title: '', children: [], parentNode: null,
    dataset: {}, onclick: null,
    appendChild(child) { child.parentNode = this; this.children.push(child); return child; },
    insertBefore(child, before) {
      child.parentNode = this;
      const idx = this.children.indexOf(before);
      if (idx < 0) this.children.push(child); else this.children.splice(idx, 0, child);
      return child;
    },
    remove() {
      if (!this.parentNode) return;
      this.parentNode.children = this.parentNode.children.filter((c) => c !== this);
      this.parentNode = null;
    },
    setAttribute() {},
    addEventListener() {},
    querySelector(selector) {
      // Supports compound class selectors like `.a.b` (all classes required), not just `.a`.
      const wanted = selector.split('.').filter(Boolean);
      for (const child of this.children) {
        const have = new Set(String(child.className || '').split(/\s+/).filter(Boolean));
        if (wanted.every((w) => have.has(w))) return child;
        const nested = child.querySelector(selector);
        if (nested) return nested;
      }
      return null;
    },
  };
  el.classList = {
    add(...classes) {
      const values = new Set(String(el.className || '').split(/\s+/).filter(Boolean));
      classes.forEach((value) => values.add(value));
      el.className = Array.from(values).join(' ');
    },
    remove(...classes) {
      const removed = new Set(classes);
      el.className = String(el.className || '').split(/\s+/).filter((v) => v && !removed.has(v)).join(' ');
    },
    contains(c) { return String(el.className || '').split(/\s+/).includes(c); },
    toggle(c) { if (this.classList.contains(c)) this.classList.remove(c); else this.classList.add(c); },
  };
  return el;
}

// ===========================================================================================
// The sessions-list resumeBlocked:false clearing branch must skip
// restore_retries_exhausted (extracted precisely -- this is a self-contained conditional inside
// the much larger onSessionsList; slicing it directly keeps the test fast and focused).
// ===========================================================================================
function extractSessionsListResumeBlockedBlock() {
  const anchor = "if (Object.prototype.hasOwnProperty.call(sess, 'resumeBlocked')) {";
  const start = rawHtml.indexOf(anchor);
  assert.ok(start >= 0, 'sessions-list resumeBlocked block is missing');
  let depth = 0;
  for (let index = start; index < rawHtml.length; index += 1) {
    if (rawHtml[index] === '{') depth += 1;
    else if (rawHtml[index] === '}' && --depth === 0) return rawHtml.slice(start, index + 1);
  }
  throw new Error('unterminated resumeBlocked block');
}

function buildSessionsListBlockContext() {
  const resumeBlockedCalls = [];
  const overlayRenderCalls = [];
  const lifecycleByTab = new Map();
  const repaints = [];
  const clears = [];
  const ctx = {
    lifecycleByTab, repaints, clears,
    _resumeClientSessionId: (s) => s._id,
    _presentationStore: {
      getSessionState: (id) => ({ lifecycle: lifecycleByTab.get(id) || 'active' }),
      updateSessionPresentation: (id, patch) => repaints.push([id, patch]),
    },
    _clearSessionLifecycle: (s, family) => {
      clears.push([s, family]);
      // The real helper drops the store entry to `active` (index.html _clearSessionLifecycle), so
      // the server-owned-lifecycle tests can assert the lifecycle the next tick would read, not just the call.
      lifecycleByTab.set(s._id, 'active');
    },
    onSessionResumeBlocked: (payload) => resumeBlockedCalls.push(payload),
    _renderResumeBlockedOverlay: (existing, payload) => overlayRenderCalls.push({ existing, payload }),
    Object, Number, Math, String,
  };
  vm.runInNewContext(
    `function apply(existing, sess) {\n${extractSessionsListResumeBlockedBlock()}\n}\nthis.apply = apply;`,
    ctx,
  );
  return { ctx, resumeBlockedCalls, overlayRenderCalls };
}

test('a sessions-list tick with resumeBlocked:false does NOT clear restore_retries_exhausted', () => {
  const { ctx, resumeBlockedCalls } = buildSessionsListBlockContext();
  const existing = {
    _id: 's1', container: makeEl('div'),
    _resumeBlocked: true, _resumeBlockedCode: 'restore_retries_exhausted',
    _resumeBlockedMessage: 'CTM could not prepare this session after several tries.',
    _resumeBlockedDetail: '', _resumeBlockedAttempts: 3,
  };
  ctx.apply(existing, { id: 's1', resumeBlocked: false });
  assert.equal(existing._resumeBlocked, true, 'the client-owned exhausted block must survive a routine sessions-list tick');
  assert.equal(existing._resumeBlockedCode, 'restore_retries_exhausted');
  assert.equal(resumeBlockedCalls.length, 0);
});

test('a sessions-list tick with resumeBlocked:false still clears any OTHER resume-blocked code (regression guard)', () => {
  const { ctx } = buildSessionsListBlockContext();
  ctx.lifecycleByTab.set('s2', 'resume-blocked');
  const container = makeEl('div');
  const existing = {
    _id: 's2', container,
    _resumeBlocked: true, _resumeBlockedCode: 'resume_no_output',
    _resumeBlockedMessage: 'x', _resumeBlockedDetail: 'y', _resumeBlockedAttempts: 2,
  };
  ctx.apply(existing, { id: 's2', resumeBlocked: false });
  assert.equal(existing._resumeBlocked, false);
  assert.equal(existing._resumeBlockedCode, '');
  // The store leaves resume-blocked and the renderer removes the card (and rail line) itself.
  assert.equal(ctx.clears.length, 1);
  assert.equal(ctx.clears[0][0], existing);
  assert.equal(ctx.clears[0][1], 'restore');
});

test('a sessions-list tick with resumeBlocked:false while a Check again is pending clears neither the block nor the lifecycle', () => {
  const { ctx } = buildSessionsListBlockContext();
  ctx.lifecycleByTab.set('s3', 'resume-blocked');
  const existing = { _id: 's3', container: makeEl('div'), _resumeBlocked: true, _resumeBlockedCode: 'missing_claude_transcript', _resumeCheckPending: true };
  ctx.apply(existing, { id: 's3', resumeBlocked: false });
  assert.equal(existing._resumeBlocked, true);
  assert.equal(existing._resumeBlockedCode, 'missing_claude_transcript');
  assert.equal(ctx.clears.length, 0);
});

test('a non-pending clear never clears a loading lifecycle (a Retry in flight), only resume-blocked', () => {
  const { ctx } = buildSessionsListBlockContext();
  ctx.lifecycleByTab.set('s4', 'loading');
  const existing = { _id: 's4', container: makeEl('div'), _resumeBlocked: true, _resumeBlockedCode: 'resume_no_output' };
  ctx.apply(existing, { id: 's4', resumeBlocked: false });
  assert.equal(existing._resumeBlocked, false);
  assert.equal(ctx.clears.length, 0, 'the loading cover is not this tick\'s to clear');
});

// ===========================================================================================
// A SERVER-owned
// resume-blocked lifecycle must follow the server's `resumeBlocked` row, not this client object's
// `_resumeBlocked` flag. A `created` replacement rebuilds the client object (flag unset) while
// `_presentationStore` -- keyed by session id -- keeps the card, and the flag-only test then
// stranded the card's shell (and the loading cover it hosts) forever. The client-owned
// restore_retries_exhausted branch above keeps its precedence.
// ===========================================================================================

test('server-owned lifecycle (a): a truthful resumeBlocked:false row clears a resume-blocked lifecycle even when this client object never saw the flag', () => {
  const { ctx } = buildSessionsListBlockContext();
  ctx.lifecycleByTab.set('restore-tab-a', 'resume-blocked');
  // The replacement's own object: no `_resumeBlocked` at all (undefined), only the container.
  const existing = { _id: 'restore-tab-a', container: makeEl('div') };
  ctx.apply(existing, { id: 'restore-tab-a', resumeBlocked: false });
  assert.equal(ctx.clears.length, 1, 'the server row is the authority for a server-owned block');
  assert.equal(ctx.clears[0][0], existing);
  assert.equal(ctx.clears[0][1], 'restore');
  assert.equal(ctx.lifecycleByTab.get('restore-tab-a'), 'active', 'the store must leave resume-blocked so the cover can dismiss');
});

test('server-owned lifecycle (a): the same row with the flag explicitly false (not just unset) clears too', () => {
  const { ctx } = buildSessionsListBlockContext();
  ctx.lifecycleByTab.set('restore-tab-a-false', 'resume-blocked');
  const existing = { _id: 'restore-tab-a-false', container: makeEl('div'), _resumeBlocked: false };
  ctx.apply(existing, { id: 'restore-tab-a-false', resumeBlocked: false });
  assert.equal(ctx.clears.length, 1);
  assert.equal(ctx.lifecycleByTab.get('restore-tab-a-false'), 'active');
});

test('server-owned lifecycle (b): a pending Check again is not a clear -- the flag-less store lifecycle survives the tick', () => {
  const { ctx } = buildSessionsListBlockContext();
  ctx.lifecycleByTab.set('restore-tab-b', 'resume-blocked');
  const existing = { _id: 'restore-tab-b', container: makeEl('div'), _resumeCheckPending: true };
  ctx.apply(existing, { id: 'restore-tab-b', resumeBlocked: false });
  assert.equal(ctx.clears.length, 0, 'its answer arrives on its own');
  assert.equal(ctx.lifecycleByTab.get('restore-tab-b'), 'resume-blocked');
});

test('server-owned lifecycle (c): a loading cover is not this tick\'s to clear for a flag-less client object either', () => {
  const { ctx } = buildSessionsListBlockContext();
  ctx.lifecycleByTab.set('restore-tab-c', 'loading');
  const existing = { _id: 'restore-tab-c', container: makeEl('div') };
  ctx.apply(existing, { id: 'restore-tab-c', resumeBlocked: false });
  assert.equal(ctx.clears.length, 0, 'a Retry in flight owns the loading cover');
  assert.equal(ctx.lifecycleByTab.get('restore-tab-c'), 'loading');
});

test('server-owned lifecycle (d): the client-owned exhausted branch keeps precedence -- no clear, and the card is repainted in place', () => {
  const { ctx, overlayRenderCalls } = buildSessionsListBlockContext();
  ctx.lifecycleByTab.set('restore-tab-d', 'resume-blocked');
  const existing = {
    _id: 'restore-tab-d', container: makeEl('div'),
    _resumeBlocked: true, _resumeBlockedCode: 'restore_retries_exhausted',
    _resumeBlockedMessage: 'm', _resumeBlockedDetail: '', _resumeBlockedAttempts: 3,
  };
  ctx.apply(existing, { id: 'restore-tab-d', resumeBlocked: false });
  assert.equal(ctx.clears.length, 0, 'the new branch must not clear a lifecycle the exhausted branch owns');
  assert.equal(ctx.lifecycleByTab.get('restore-tab-d'), 'resume-blocked');
  assert.equal(existing._resumeBlocked, true);
  assert.equal(overlayRenderCalls.length, 0, 'the store already holds the card, so it repaints under the surface rule');
  assert.equal(JSON.stringify(ctx.repaints), JSON.stringify([['restore-tab-d', {}]]));
});

// ===========================================================================================
// _clearExhaustedResumeBlock -- the shared clearing mechanism used by
// onSessionRestoreStarted / onSessionRestoreDeferred{starting:true} (and already by
// _retryBlockedResume's own inline clearing).
// ===========================================================================================
function buildClearExhaustedContext() {
  const clearLifecycleCalls = [];
  const ctx = {
    _clearSessionLifecycle: (s, family) => clearLifecycleCalls.push({ id: s._id, family }),
  };
  vm.runInNewContext(`${fn('_clearExhaustedResumeBlock')}\nthis.clear = _clearExhaustedResumeBlock;`, ctx);
  return { ctx, clearLifecycleCalls };
}

test('_clearExhaustedResumeBlock is a no-op for a non-exhausted or absent block', () => {
  const { ctx, clearLifecycleCalls } = buildClearExhaustedContext();
  assert.equal(ctx.clear(null), false);
  assert.equal(ctx.clear({ _id: 'a' }), false);
  assert.equal(ctx.clear({ _id: 'b', _resumeBlocked: true, _resumeBlockedCode: 'resume_no_output' }), false);
  assert.equal(clearLifecycleCalls.length, 0);
});

test('_clearExhaustedResumeBlock fully clears the exhausted block and drops the card via _clearSessionLifecycle(restore)', () => {
  const { ctx, clearLifecycleCalls } = buildClearExhaustedContext();
  const s = {
    _id: 'c', _resumeBlocked: true, _resumeBlockedCode: 'restore_retries_exhausted',
    _resumeBlockedMessage: 'm', _resumeBlockedDetail: 'd', _resumeBlockedAttempts: 3,
  };
  assert.equal(ctx.clear(s), true);
  assert.equal(s._resumeBlocked, false);
  assert.equal(s._resumeBlockedCode, '');
  assert.equal(s._resumeBlockedMessage, '');
  assert.equal(s._resumeBlockedDetail, '');
  assert.equal(s._resumeBlockedAttempts, 0);
  assert.deepEqual(clearLifecycleCalls, [{ id: 'c', family: 'restore' }]);
});

test('_clearExhaustedResumeBlock is exported on window and IS the real function (behavioural, not textual)', () => {
  const clearLifecycleCalls = [];
  const ctx = { window: {}, _clearSessionLifecycle: (s, family) => clearLifecycleCalls.push(family) };
  vm.runInNewContext(
    `${fn('_clearExhaustedResumeBlock')}\nwindow._ctmClearExhaustedResumeBlock = _clearExhaustedResumeBlock;`,
    ctx,
  );
  const s = { _id: 'export-check', _resumeBlocked: true, _resumeBlockedCode: 'restore_retries_exhausted' };
  assert.equal(typeof ctx.window._ctmClearExhaustedResumeBlock, 'function');
  assert.equal(ctx.window._ctmClearExhaustedResumeBlock(s), true);
  assert.equal(s._resumeBlocked, false, 'the exported reference must be the real, behaving function');
  assert.deepEqual(clearLifecycleCalls, ['restore']);
});

// ===========================================================================================
// Wiring: onSessionRestoreStarted / onSessionRestoreDeferred{starting:true} call
// _clearExhaustedResumeBlock at the top, before they show the cover. Behavioural call-log order
// check -- runs the REAL handler and records the actual invocation order, rather than
// asserting on the source text.
// ===========================================================================================
test('onSessionRestoreStarted calls _clearExhaustedResumeBlock before _showLoadingOverlay (behavioural order)', () => {
  const order = [];
  const state = { sessions: new Map() };
  const ctx = {
    state,
    clearTimeout() {},
    _setSessionRestoreUiState() {},
    _clearExhaustedResumeBlock: (s) => order.push('clearExhaustedResumeBlock'),
    _showLoadingOverlay: (s, opts) => order.push('showLoadingOverlay'),
    _setLoadingOverlayLabel() {},
  };
  vm.runInNewContext(`${fn('_hasPaintedCachedResumeSnapshot')}\n${fn('_clearRestoreRetryNarration')}\n${fn('onSessionRestoreStarted')}\nthis.handle = onSessionRestoreStarted;`, ctx);
  const s = { _id: 'order-started', container: makeEl('div') };
  state.sessions.set('order-started', s);
  ctx.handle({ id: 'order-started' });
  assert.deepEqual(order, ['clearExhaustedResumeBlock', 'showLoadingOverlay']);
});

test('onSessionRestoreDeferred{starting:true} calls _clearExhaustedResumeBlock before _showLoadingOverlay (behavioural order)', () => {
  const order = [];
  const state = { sessions: new Map() };
  const ctx = {
    state,
    clearTimeout() {},
    _terminalBufferLooksLikeRestorePlaceholder() { return false; },
    _terminalBufferHasMeaningfulContent() { return false; },
    _applyServerRestoreStartingPhase() {},
    _setSessionRestoreUiState() {},
    _clearExhaustedResumeBlock: (s) => order.push('clearExhaustedResumeBlock'),
    sessionLifecycleView() { return { state: 'idle' }; },
    _clearSessionLifecycle() {},
    _showLoadingOverlay: (s, opts) => order.push('showLoadingOverlay'),
    _setLoadingOverlayLabel() {},
  };
  vm.runInNewContext(`${fn('_clearRestoreRetryNarration')}\n${fn('onSessionRestoreDeferred')}\nthis.handle = onSessionRestoreDeferred;`, ctx);
  const s = { _id: 'order-deferred', container: makeEl('div') };
  state.sessions.set('order-deferred', s);
  ctx.handle({ id: 'order-deferred', starting: true });
  assert.deepEqual(order, ['clearExhaustedResumeBlock', 'showLoadingOverlay']);
});

function buildRestoreStartedContext() {
  const clearLifecycleCalls = [];
  const showOverlayCalls = [];
  const state = { sessions: new Map() };
  const ctx = {
    state,
    clearTimeout() {},
    _setSessionRestoreUiState() {},
    _clearSessionLifecycle: (s, family) => clearLifecycleCalls.push(family),
    _showLoadingOverlay: (s, opts) => showOverlayCalls.push(opts),
  };
  vm.runInNewContext(
    `${fn('_hasPaintedCachedResumeSnapshot')}\n${fn('_clearExhaustedResumeBlock')}\n${fn('_setLoadingOverlayLabel')}\n${fn('_clearRestoreRetryNarration')}\n${fn('onSessionRestoreStarted')}\nthis.handle = onSessionRestoreStarted;`,
    ctx,
  );
  return { ctx, state, clearLifecycleCalls, showOverlayCalls };
}

test('onSessionRestoreStarted clears an exhausted block before narrating the fresh cover', () => {
  const { ctx, state, clearLifecycleCalls, showOverlayCalls } = buildRestoreStartedContext();
  const s = {
    _id: 'started-exhausted', container: makeEl('div'),
    _resumeBlocked: true, _resumeBlockedCode: 'restore_retries_exhausted',
    _resumeBlockedMessage: 'm', _resumeBlockedDetail: 'd', _resumeBlockedAttempts: 3,
  };
  state.sessions.set('started-exhausted', s);
  ctx.handle({ id: 'started-exhausted' });
  assert.equal(s._resumeBlocked, false);
  assert.equal(s._resumeBlockedCode, '');
  assert.ok(clearLifecycleCalls.includes('restore'), 'the exhausted card must be dropped via the same path _retryBlockedResume uses');
  assert.equal(showOverlayCalls.length, 1, 'a fresh loading cover must be shown once the block is cleared');
});

// ===========================================================================================
// _setLoadingOverlayLabel must never clobber the resume-blocked/exhausted card.
// ===========================================================================================
test('_setLoadingOverlayLabel leaves a `.is-static` card label intact', () => {
  const ctx = {};
  vm.runInNewContext(`${fn('_setLoadingOverlayLabel')}\nthis.set = _setLoadingOverlayLabel;`, ctx);
  const overlay = makeEl('div');
  const label = makeEl('span');
  label.className = 'snapshot-loading-text is-static';
  label.textContent = "CTM could not prepare this session after several tries.";
  overlay.appendChild(label);
  const container = makeEl('div');
  container.appendChild(overlay);
  const s = { container };
  ctx.set(s, 'Resuming session…');
  assert.equal(label.textContent, "CTM could not prepare this session after several tries.");
});

test('_setLoadingOverlayLabel leaves the card intact when s._resumeBlocked is true even without .is-static (belt-and-suspenders)', () => {
  const ctx = {};
  vm.runInNewContext(`${fn('_setLoadingOverlayLabel')}\nthis.set = _setLoadingOverlayLabel;`, ctx);
  const overlay = makeEl('div');
  const label = makeEl('span');
  label.className = 'snapshot-loading-text';
  label.textContent = 'card copy';
  overlay.appendChild(label);
  const container = makeEl('div');
  container.appendChild(overlay);
  const s = { container, _resumeBlocked: true };
  ctx.set(s, 'Resuming session…');
  assert.equal(label.textContent, 'card copy');
});

test('_setLoadingOverlayLabel still updates an ordinary (non-card) label', () => {
  const ctx = {};
  vm.runInNewContext(`${fn('_setLoadingOverlayLabel')}\nthis.set = _setLoadingOverlayLabel;`, ctx);
  const overlay = makeEl('div');
  const label = makeEl('span');
  label.className = 'snapshot-loading-text';
  label.textContent = 'Restoring session…';
  overlay.appendChild(label);
  const container = makeEl('div');
  container.appendChild(overlay);
  const s = { container };
  ctx.set(s, 'Resuming session…');
  assert.equal(label.textContent, 'Resuming session…');
});

// ===========================================================================================
// runtime-20.js's _renderResumeLoadingOverlay writes the
// loading copy into `.snapshot-loading-text` of whatever `.snapshot-loading-overlay` is mounted --
// and the resume-blocked card's shell carries that SAME class (index.html ~3825). It must stand
// down while the store lifecycle is `resume-blocked`; the card's own renderer owns that copy.
// ===========================================================================================
function buildResumeLoadingOverlayContext(lifecycleById) {
  const ctx = {
    Date, Math, Number, String, Promise, Set,
    _resumeLoadingText: () => 'Synchronizing session…\nreconnecting live session…',
    _resumeStateForSession: () => ({ state: 'loading' }),
    _renderResumeOptionStrip() {},
    _resumeTerminalFirstEnabled: () => false,
    _dismissLoadingOverlay() {},
    _renderResumeSkeletonPreview() {},
    _resumeClientSessionId: (s) => s._id,
    _presentationStore: { getSessionState: (id) => ({ lifecycle: lifecycleById.get(id) || 'active' }) },
  };
  vm.runInNewContext(
    `${fnFrom(runtime20, '_renderResumeLoadingOverlay')}\nthis.render = _renderResumeLoadingOverlay;`,
    ctx,
  );
  return ctx;
}

function overlayShellWithLabel(text) {
  const overlay = makeEl('div');
  overlay.className = 'snapshot-loading-overlay';
  const label = makeEl('span');
  label.className = 'snapshot-loading-text';
  label.textContent = text;
  overlay.appendChild(label);
  const container = makeEl('div');
  container.appendChild(overlay);
  return { container, label };
}

test('the loading renderer stands down on a shell the resume-blocked card owns', () => {
  const ctx = buildResumeLoadingOverlayContext(new Map([['card-shell', 'resume-blocked']]));
  const { container, label } = overlayShellWithLabel('CTM could not resume this session.');
  assert.equal(ctx.render({ _id: 'card-shell', container }), false,
    'the card owns this shell; the loading renderer must not claim it');
  assert.equal(label.textContent, 'CTM could not resume this session.',
    'the card copy is the truth -- a loading label is what made a stranded card read as a stuck resume');
});

test('a loading lifecycle still gets the loading copy (unchanged behaviour)', () => {
  const ctx = buildResumeLoadingOverlayContext(new Map([['loading-shell', 'loading']]));
  const { container, label } = overlayShellWithLabel('Restoring session…');
  assert.equal(ctx.render({ _id: 'loading-shell', container }), true,
    'a genuine loading cover is still this renderer\'s to paint');
  assert.match(label.textContent, /^Synchronizing session…/);
});

// ===========================================================================================
// Retryable-failure mount authority. Builds a REAL resume-state pipeline
// (public/js/resume-state.js + the real _resumeSignalsForSession/_resumeStateForSession) so the
// dismiss-authority ladder in _showLoadingOverlay is exercised with genuine derived state, not a
// hand-picked stub -- the whole point is that the ladder's real logic must
// treat a retryable failure like a real "starting" notice.
// ===========================================================================================
function buildShowLoadingOverlayIntegrationContext(overrides) {
  const state = { sessions: new Map(), activeTab: null, _socketGeneration: 0, ws: { readyState: 1 } };
  const calls = { dismiss: [], project: [], clearLifecycle: [], timers: [] };
  let nextTimerId = 1;
  const ctx = Object.assign({
    window: {
      ResumeState,
      TerminalBootstrapClient: { terminalBootstrapChipState: () => ({ text: '', exhausted: false }) },
      TERMINAL_BOOTSTRAP_RETRY_BUDGET: 5,
    },
    document: { createElement: makeEl },
    state,
    // _applyServerRestoreStartingPhase stores one verdict row via applyStatusRow (session-selectors.js).
    SessionPhase: require('../public/js/session-phase'),
    applyStatusRow: (s, row) => { s._statusRow = { status: row.status, reason: row.statusReason, verdictAt: row.verdictAt }; },
    Date, Math, Number, String, Boolean, Array, JSON,
    console,
    clearTimeout: (id) => { calls.timers = calls.timers.filter((t) => t.id !== id); },
    setTimeout: (callback, ms) => {
      const id = nextTimerId++;
      calls.timers.push({ id, ms, fn: callback });
      return id;
    },
    clearInterval: () => {},
    setInterval: () => 0,
    // DOM/lifecycle stubs
    _renderResumeChip: () => {},
    _resumeTerminalFirstEnabled: () => false,
    _renderResumeOptionStrip: () => {},
    _resumeChipUiEnabled: () => true,
    _dismissLoadingOverlay: (s, opts) => calls.dismiss.push(opts || {}),
    _clearSessionLifecycle: (s, family) => calls.clearLifecycle.push(family),
    _maybeSeedResumePreview: () => {},
    _projectSessionLifecycle: (s, lifecycle, opts) => {
      calls.project.push({ lifecycle, opts });
      if (!s.container.querySelector('.snapshot-loading-overlay')) {
        const overlay = makeEl('div');
        overlay.className = 'snapshot-loading-overlay';
        const label = makeEl('span');
        label.className = 'snapshot-loading-text';
        overlay.appendChild(label);
        s.container.appendChild(overlay);
      }
    },
    _ensureReadinessHonestyMonitor: () => {},
    _isLargeCodexResumeStillLoading: () => false,
    _renderCodexResumeLoadingOverlay: () => {},
    _sessionRestoreDeferred: (s) => !!(s && s._restoreDeferred === true),
    _terminalBufferHasMeaningfulContent: () => false,
    _terminalBufferLooksLikeRestorePlaceholder: () => false,
    _sessionViewState: () => null,
    _terminalRestorePhases: () => ({ DEGRADED: 'degraded' }),
    _terminalViewReadyBlockers: () => [],
    _maybeMarkTerminalViewReady: () => {},
    // real resume-state pipeline dependencies
    _clientAgentTypeForSession: () => 'claude',
    normalizeLiveSessionStatus: (v) => v || '',
    _resumeWaitAffordanceEnabled: () => false,
    _syncTerminalInputOwnership: () => {},
    _observeResumeInputEdges: () => {},
    _clearSessionRestoreUiState: () => {},
  }, overrides || {});
  vm.createContext(ctx);
  vm.runInContext(
    [
      fnFrom(sessionCommandsSrc, '_resumeSignalsForSession'),
      fnFrom(sessionCommandsSrc, '_resumeStateForSession'),
      fn('_isPlainResumeLoadingState'),
      fn('_applyServerRestoreStartingPhase'),
      fn('_setSessionRestoreUiState'),
      fn('_restoreFailureIsRetryable'),
      fn('_restoreRetrySuffix'), // shared suffix helper _restoreRetryLabel now calls
      fn('_restoreRetryLabel'),
      fn('_setLoadingOverlayLabel'),
      fn('_clearRestoreRetryNarration'),
      constStatement('RESUME_BLOCKED_COPY_EXHAUSTED_CODES'),
      constStatement('RESUME_BLOCKED_COPY'),
      // The narration carrier moved out of _showLoadingOverlay to module scope
      // (public/js/index/restore-narration-watchdog.js), so _degradeTick and every mount path
      // call these by name now. The sibling restore-failed harness already extracts them; do the same here so the
      // re-armed degrade tick's staleness verdict resolves instead of throwing ReferenceError.
      fn('_narrationStaleVerdict'),
      fn('_runStaleNarrationSelfHeal'),
      fn('_armNarrationStaleWatchdog'),
      fn('_showLoadingOverlay'),
      fn('onSessionRestoreFailed'),
      'this.showLoadingOverlay = _showLoadingOverlay;',
      'this.handleFailed = onSessionRestoreFailed;',
    ].join('\n'),
    ctx,
  );
  return { ctx, state, calls };
}

test('with the bootstrap/socket-generation dismiss guard satisfied, a retryable failure on a content-free session still leaves the cover mounted', () => {
  const { ctx, state, calls } = buildShowLoadingOverlayIntegrationContext();
  const s = { _id: 's-cover', container: makeEl('div'), term: {} };
  // Guard preconditions: _terminalBootstrapPending !== true, socket generations match.
  s._terminalBootstrapPending = false;
  s._stateSyncSequenceSocketGeneration = 0;
  state.sessions.set('s-cover', s);

  ctx.handleFailed({ id: 's-cover', retryable: true, attempt: 2, maxAttempts: 4, code: 'launch_timeout' });

  assert.equal(calls.dismiss.length, 0, 'the dismiss guard must not fire once dismissBlocked is genuinely true');
  const overlay = s.container.querySelector('.snapshot-loading-overlay');
  assert.ok(overlay, 'the cover must be mounted');
  assert.equal(overlay.querySelector('.snapshot-loading-text').textContent, 'Preparing session… retry 2 of 4');
  assert.equal(s._restoreDeferredStarting, true);
});

test('the re-armed degrade tick after a retryable failure keeps the cover and narrates "Still preparing…" instead of dismissing', () => {
  const { ctx, state, calls } = buildShowLoadingOverlayIntegrationContext();
  const s = { _id: 's-degrade', container: makeEl('div'), term: {} };
  s._terminalBootstrapPending = false;
  s._stateSyncSequenceSocketGeneration = 0;
  state.sessions.set('s-degrade', s);

  ctx.handleFailed({ id: 's-degrade', retryable: true, attempt: 1, maxAttempts: 3, code: 'x' });
  assert.equal(calls.timers.length, 1, 'exactly one degrade tick must be armed on first mount');

  // Simulate the 15s degrade tick firing.
  calls.timers[calls.timers.length - 1].fn();

  assert.equal(calls.dismiss.length, 0, 'the degrade tick must never dismiss while a retry is in flight');
  const overlay = s.container.querySelector('.snapshot-loading-overlay');
  assert.ok(overlay, 'the cover must still be mounted after the degrade tick');
  assert.equal(overlay.querySelector('.snapshot-loading-text').textContent, 'Still preparing session… retry 1 of 3');
  assert.equal(calls.timers.length, 2, 'the tick must re-arm itself for another 15s window');
  // Merged from a now-deleted duplicate test ("a FRESH narration still
  // re-arms...") -- its only assertion not already covered above.
  assert.ok(s._restoreRetryNarration, 'the narration must survive a fresh tick');
});

test('regression guard: awaiting_user still routes to the option strip, never the cover', () => {
  const dismissCalls = [];
  const optionStripCalls = [];
  const ctx = {
    window: {},
    _renderResumeChip: () => {},
    _resumeStateForSession: () => ({ state: 'awaiting_user' }),
    _resumeTerminalFirstEnabled: () => true,
    _renderResumeOptionStrip: (s) => optionStripCalls.push(s._id),
    _dismissLoadingOverlay: (s, opts) => dismissCalls.push(opts),
    _projectSessionLifecycle: () => { throw new Error('must never mount the cover for awaiting_user'); },
  };
  vm.runInNewContext(`${fn('_showLoadingOverlay')}\nthis.show = _showLoadingOverlay;`, ctx);
  const s = { _id: 'awaiting', container: makeEl('div') };
  ctx.show(s, { resuming: true });
  assert.deepEqual(optionStripCalls, ['awaiting']);
  assert.equal(JSON.stringify(dismissCalls), JSON.stringify([{ authority: 'activation-ready' }]));
});

// ===========================================================================================
// The chip-only mount path (content already exists) never shows the
// full cover, so a retryable failure's narration has no consumer unless the chip text carries it.
// ===========================================================================================
function renderChip(session, overrides) {
  const container = makeEl('div');
  session.container = container;
  const state = { activeTab: null };
  const ctx = Object.assign({
    window: {
      ResumeState: { STATES: ResumeState.STATES },
      TerminalBootstrapClient: { terminalBootstrapChipState: () => ({ text: '', exhausted: false }) },
      TERMINAL_BOOTSTRAP_RETRY_BUDGET: 5,
    },
    document: { createElement: makeEl },
    state,
    Date, Math, Number, String, Boolean, Array,
    clearTimeout: () => {}, setTimeout: () => 0, clearInterval: () => {}, setInterval: () => 0,
    _resumeChipUiEnabled: () => true,
    _resumeClientSessionId: (s) => s._id,
    _resumeStateForSession: () => ({
      chipVisible: true, chipPending: false, state: 'preview', chipIcon: '', chipText: 'fallback chip text',
    }),
    _renderResumeChipFlyout: () => {},
  }, overrides || {});
  vm.runInNewContext(
    `${fn('_chipStateClass')}\n${fn('_restoreRetrySuffix')}\n${fn('_restoreRetryLabel')}\n${fnFrom(runtime20, '_renderResumeChip')}\nthis.render = _renderResumeChip;`,
    ctx,
  );
  ctx.render(session);
  return container.children.find((c) => c.className.includes('resume-chip'));
}

test('a retryable failure narration flows into the resume chip text', () => {
  const s = { _id: 'chip-1', _restoreRetryNarration: { attempt: 1, maxAttempts: 3, code: 'x' } };
  const chip = renderChip(s);
  const textEl = chip.querySelector('.resume-chip-text');
  assert.match(textEl.textContent, /retry 1 of 3/);
});

test('with no retry narration, the chip falls back to the ordinary reducer text', () => {
  const s = { _id: 'chip-2' };
  const chip = renderChip(s);
  const textEl = chip.querySelector('.resume-chip-text');
  assert.equal(textEl.textContent, 'fallback chip text');
});

// ===========================================================================================
// _restoreRetryNarration is cleared on _retryBlockedResume too.
// ===========================================================================================
test('_retryBlockedResume clears _restoreRetryNarration (a manual retry supersedes server-retry narration)', () => {
  // The bare assignment this used to grep for is now the named
  // _clearRestoreRetryNarration helper, so assert BEHAVIOURALLY through the real functions.
  const cleared = [];
  const ctx = {
    Number, String, window: {},
    send() {},
    _resumeClientSessionId: (s) => s._id,
    _clearSessionLifecycle() {},
    _showLoadingOverlay() {},
    _ensureResumeLoadingOverlay() {},
  };
  vm.runInNewContext(
    `${fn('_clearRestoreRetryNarration')}\n${fnFrom(runtime20, '_enterResumingFromBlocked')}\n${fnFrom(runtime20, '_resumeRetryMessage')}\n${fnFrom(runtime20, '_retryBlockedResume')}\nthis.retry = _retryBlockedResume;`,
    ctx,
  );
  const s = { _id: 'manual-retry', _restoreRetryNarration: { attempt: 2, maxAttempts: 4 }, term: null };
  assert.equal(ctx.retry(s), true);
  assert.equal(s._restoreRetryNarration, null);
  assert.equal(s._resumeBlocked, false);
});

// ===========================================================================================
// Behavioural assertions for _restoreFailureIsRetryable through the real window export,
// instead of textual assert.match on the source.
// ===========================================================================================
test('window._ctmRestoreFailureIsRetryable is callable and behaves per the retryable contract', () => {
  const ctx = { window: {} };
  vm.runInNewContext(`${fn('_restoreFailureIsRetryable')}\nwindow._ctmRestoreFailureIsRetryable = _restoreFailureIsRetryable;`, ctx);
  assert.equal(ctx.window._ctmRestoreFailureIsRetryable({ retryable: true }), true);
  assert.equal(ctx.window._ctmRestoreFailureIsRetryable({ retryable: false, code: 'x' }), false);
  assert.equal(ctx.window._ctmRestoreFailureIsRetryable({ code: 'x' }), true);
  assert.equal(ctx.window._ctmRestoreFailureIsRetryable({}), false);
});

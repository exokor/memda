'use strict';
// Final whole-branch review fix wave. Client-side items:
//
//   (Important) the exhausted branch delegated to onSessionResumeBlocked unconditionally.
//        With no `s.container` (or an unrecognized code) runtime-20.js's overlay render refuses
//        and falls back to onSessionRestoreFailed -- but by then `_resumeBlocked = true` and
//        `_resumeBlockedCode = 'restore_retries_exhausted'` are already set, input is revoked,
//        no card is mounted, and the sessions-list guard deliberately REFUSES to clear a
//        client-owned exhausted block. Result: an unclearable dead session until reload.
//   (Important) the same guard also has to be able to REPAINT: the chip-only branch
//        drops the card via _clearSessionLifecycle(s,'restore'), so a later sessions-list tick
//        can find the flag set with no `.is-resume-blocked` overlay mounted anywhere.
//   (Important) the retraction was wired only on the byte path and the LEGACY frame branch. On the
//        contentFrameV2 branch (the live route) a painted banner was never retracted, so a
//        stale `_restoreFailureBannerActive` made the NEXT raw byte prepend a full reset and
//        wipe an authoritative screen the server had already painted.
//   (minor) the 8 `_restoreRetryNarration = null` sites become one named helper, and the
//        MISSING 8th call (onSessionRestoreDeferred's non-starting parked/paused branch) lands.
//   (minor) chip/flyout precedence: `refused` ("Still resuming - key not sent") is a fact
//        about a keystroke the user just typed and outranks the retry narration; the narration
//        then outranks bootstrapUnavailable/stabilizing.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { readDashboardClientSource } = require('./helpers/dashboard-client-source');
const { extractFunctionSource } = require('./helpers/source-slice');

const root = path.join(__dirname, '..');
const rawHtml = fs.readFileSync(path.join(root, 'public', 'index.html'), 'utf8');
const html = readDashboardClientSource(root);
const runtime10 = fs.readFileSync(path.join(root, 'public', 'js', 'terminal', 'runtime-10.js'), 'utf8')
  + fs.readFileSync(path.join(root, 'public', 'js', 'terminal', 'runtime-10-b.js'), 'utf8');
const runtime20 = fs.readFileSync(path.join(root, 'public', 'js', 'terminal', 'runtime-20.js'), 'utf8');

function fnFrom(source, name) {
  return extractFunctionSource(source, name, { kind: 'function' }).text;
}
function fn(name) { return fnFrom(html, name); }
// onSessionRestoreDeferred/Started schedule their render check through requestOwnerFrame
// (public/js/core/frame-slot.js); compile the real primitive over the test's requestAnimationFrame stub.
const FRAME_SLOT_SRC = require('node:fs').readFileSync(require('node:path').join(__dirname, '..', 'public', 'js', 'core', 'frame-slot.js'), 'utf8');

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
    dataset: {}, onclick: null, innerHTML: '',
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
      const wanted = selector.split('.').filter(Boolean);
      for (const child of this.children) {
        const have = new Set(String(child.className || '').split(/\s+/).filter(Boolean));
        if (wanted.every((w) => have.has(w))) return child;
        const nested = child.querySelector(selector);
        if (nested) return nested;
      }
      return null;
    },
    querySelectorAll(selector) {
      const wanted = selector.split('.').filter(Boolean);
      const out = [];
      for (const child of this.children) {
        const have = new Set(String(child.className || '').split(/\s+/).filter(Boolean));
        if (wanted.every((w) => have.has(w))) out.push(child);
        out.push(...child.querySelectorAll(selector));
      }
      return out;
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
  };
  return el;
}

// ===========================================================================

function buildRestoreFailedContext() {
  const calls = [];
  const state = { sessions: new Map() };
  const ctx = {
    state, Date, Math, String, Number, Set, console, clearTimeout() {},
    TERMINAL_FULL_RESET: '\x1bc',
    _restoreFailureIsRetryable: () => false,
    onSessionResumeBlocked: (payload) => calls.push(['resumeBlocked', payload]),
    _clearSessionRestoreUiState: () => calls.push(['clearRestoreUiState']),
    _dismissLoadingOverlay: () => calls.push(['dismissOverlay']),
    _terminalWriteTracked: (s, data) => calls.push(['write', data]),
    _forceTerminalPaint() {},
    _terminalRenderCheckFullyRendered() {},
    _clearRestoreRetryNarration: (s) => { s._restoreRetryNarration = null; },
  };
  vm.runInNewContext(
    `${constStatement('RESUME_BLOCKED_COPY_EXHAUSTED_CODES')}\n${constStatement('RESUME_BLOCKED_COPY')}\n${fn('onSessionRestoreFailed')}\nthis.handle = onSessionRestoreFailed;\nthis.copy = RESUME_BLOCKED_COPY;`,
    ctx,
  );
  return { ctx, state, calls };
}

test('the exhausted branch delegates to the card ONLY when a container can mount it', () => {
  const { ctx, state, calls } = buildRestoreFailedContext();
  const s = { _id: 'has-container', container: makeEl('div'), term: null };
  state.sessions.set('has-container', s);
  ctx.handle({ id: 'has-container', code: 'restore_prepare_failed', message: 'm', retryable: false });
  assert.deepEqual(calls.map((c) => c[0]), ['resumeBlocked']);
  assert.equal(calls[0][1].code, 'restore_retries_exhausted');
});

test('with NO container the exhausted branch takes the honest banner path and leaves no block', () => {
  const { ctx, state, calls } = buildRestoreFailedContext();
  const s = { _id: 'no-container', container: null, term: null };
  state.sessions.set('no-container', s);
  ctx.handle({ id: 'no-container', code: 'restore_prepare_failed', message: 'm', retryable: false });
  assert.equal(calls.filter((c) => c[0] === 'resumeBlocked').length, 0,
    'delegating with no container strands _resumeBlocked=true with no card and no way to clear it');
  assert.ok(calls.some((c) => c[0] === 'clearRestoreUiState'), 'it must run the terminal non-retryable path instead');
  assert.notEqual(s._resumeBlocked, true);
  assert.equal(s.needsAttach, true);
});

test('an exhausted code with no RESUME_BLOCKED_COPY entry also takes the banner path', () => {
  // Belt-and-suspenders on the SAME precondition runtime-20.js's _renderResumeBlockedOverlay
  // checks, so the two can never disagree about whether a card is mountable.
  const { ctx, state, calls } = buildRestoreFailedContext();
  delete ctx.copy.restore_retries_exhausted;
  const s = { _id: 'no-copy', container: makeEl('div'), term: null };
  state.sessions.set('no-copy', s);
  ctx.handle({ id: 'no-copy', code: 'restore_prepare_failed', message: 'm', retryable: false });
  assert.equal(calls.filter((c) => c[0] === 'resumeBlocked').length, 0);
});

test('runtime-20 onSessionResumeBlocked clears the exhausted block BEFORE falling back', () => {
  const order = [];
  const state = { sessions: new Map() };
  const ctx = {
    state, Number, String, Math, clearTimeout() {},
    _applySessionLifecycleState() {},
    _clearSessionLifecycle() {},
    _setSessionLifecycleBanner() {},
    _clearSessionRestoreUiState() {},
    _syncTerminalInputOwnership() {},
    _renderResumeBlockedOverlay: () => { order.push('renderOverlay'); return false; },
    _clearExhaustedResumeBlock: (s) => {
      order.push('clearExhausted');
      s._resumeBlocked = false;
      s._resumeBlockedCode = '';
      return true;
    },
    onSessionRestoreFailed: (msg) => order.push('restoreFailed'),
    _clearRestoreRetryNarration: (s) => { s._restoreRetryNarration = null; },
  };
  vm.runInNewContext(
    `${fnFrom(runtime20, '_resumeBlockedFactsOf')}\n${fnFrom(runtime20, 'onSessionResumeBlocked')}\nthis.handle = onSessionResumeBlocked;`,
    ctx,
  );
  const s = { _id: 'fallback', container: makeEl('div') };
  state.sessions.set('fallback', s);
  ctx.handle({ id: 'fallback', code: 'restore_retries_exhausted', message: 'm' });
  assert.deepEqual(order, ['renderOverlay', 'clearExhausted', 'restoreFailed'],
    'the fallback must retract the block it just set, or the sessions-list guard keeps it forever');
  assert.equal(s._resumeBlocked, false);
});

// ===========================================================================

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
    // The mount decision reads the presentation store, never the DOM.
    lifecycleByTab, repaints, clears,
    _resumeClientSessionId: (s) => s.id || s._id,
    _presentationStore: {
      getSessionState: (id) => ({ lifecycle: lifecycleByTab.get(id) || 'active' }),
      updateSessionPresentation: (id, patch) => repaints.push([id, patch]),
    },
    _clearSessionLifecycle: (s, family) => clears.push([s.id || s._id, family]),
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

test('a sessions-list tick REPAINTS an exhausted card whose overlay was dropped', () => {
  const { ctx, overlayRenderCalls, resumeBlockedCalls } = buildSessionsListBlockContext();
  const container = makeEl('div'); // the chip-only branch dropped the card DOM
  const existing = {
    id: 's1', _id: 's1', container,
    _resumeBlocked: true, _resumeBlockedCode: 'restore_retries_exhausted',
    _resumeBlockedMessage: 'CTM could not prepare this session after several tries.',
    _resumeBlockedDetail: 'last line', _resumeBlockedAttempts: 3,
  };
  ctx.apply(existing, { id: 's1', resumeBlocked: false, agentType: 'codex' });
  assert.equal(existing._resumeBlocked, true, 'the client-owned block still survives the tick');
  assert.equal(resumeBlockedCalls.length, 0, 'never re-enter the full handler -- it would re-revoke input');
  assert.equal(overlayRenderCalls.length, 1, 'the card must be re-rendered from the stored block');
  assert.equal(overlayRenderCalls[0].payload.code, 'restore_retries_exhausted');
  assert.equal(overlayRenderCalls[0].payload.message, 'CTM could not prepare this session after several tries.');
  assert.equal(overlayRenderCalls[0].payload.detail, 'last line');
  assert.equal(overlayRenderCalls[0].payload.attempts, 3);
});

test('a sessions-list tick does NOT re-render when the store already holds resume-blocked (it repaints under the surface rule)', () => {
  const { ctx, overlayRenderCalls } = buildSessionsListBlockContext();
  ctx.lifecycleByTab.set('s2', 'resume-blocked');
  const container = makeEl('div');
  const existing = {
    id: 's2', container,
    _resumeBlocked: true, _resumeBlockedCode: 'restore_retries_exhausted',
    _resumeBlockedMessage: 'm', _resumeBlockedDetail: '', _resumeBlockedAttempts: 3,
  };
  ctx.apply(existing, { id: 's2', resumeBlocked: false });
  assert.equal(overlayRenderCalls.length, 0);
  assert.equal(JSON.stringify(ctx.repaints), JSON.stringify([['s2', {}]]));
});

test('a non-exhausted stale block is still cleared (regression guard)', () => {
  const { ctx } = buildSessionsListBlockContext();
  ctx.lifecycleByTab.set('s3', 'resume-blocked');
  const container = makeEl('div');
  const existing = {
    id: 's3', container,
    _resumeBlocked: true, _resumeBlockedCode: 'resume_no_output',
    _resumeBlockedMessage: 'x', _resumeBlockedDetail: 'y', _resumeBlockedAttempts: 2,
  };
  ctx.apply(existing, { id: 's3', resumeBlocked: false });
  assert.equal(existing._resumeBlocked, false);
  // The store leaves resume-blocked and the renderer removes the element and the rail line itself.
  assert.equal(JSON.stringify(ctx.clears), JSON.stringify([['s3', 'restore']]));
});

// ===========================================================================

function buildRetractionContext() {
  const dismissed = [];
  const ctx = {
    Date, String, clearTimeout() {},
    TERMINAL_FULL_RESET: '\x1bc',
    _dismissLoadingOverlay: (s) => dismissed.push(s._id),
  };
  vm.runInNewContext(
    `${fnFrom(runtime10, '_retractRestorePlaceholderForAuthoritativeFrame')}\n${fnFrom(runtime10, '_consumeRestorePlaceholderForLiveOutput')}\nthis.retract = _retractRestorePlaceholderForAuthoritativeFrame;\nthis.consume = _consumeRestorePlaceholderForLiveOutput;`,
    ctx,
  );
  return { ctx, dismissed };
}

test('a v2 frame after a painted banner retracts the banner flag and the cover (no RIS)', () => {
  const { ctx, dismissed } = buildRetractionContext();
  const s = { _id: 'v2', _restoreFailureBannerActive: true, _blankCheckTimer: 7 };
  assert.equal(ctx.retract(s), true);
  assert.equal(s._restoreFailureBannerActive, false);
  assert.equal(s._restorePlaceholderActive, false);
  assert.equal(s._restoreStartupNoticeActive, false);
  assert.equal(s._blankCheckTimer, null);
  assert.deepEqual(dismissed, ['v2']);
});

test('a raw byte AFTER that v2 frame does NOT prepend a full reset', () => {
  const { ctx } = buildRetractionContext();
  const s = { _id: 'v2-then-byte', _restoreFailureBannerActive: true };
  ctx.retract(s);
  const out = ctx.consume(s, 'live bytes');
  assert.equal(out, 'live bytes', 'the v2 frame already repainted the whole screen -- a reset here wipes it');
});

test('without a v2 frame, the byte path still injects the reset (unchanged behavior)', () => {
  const { ctx } = buildRetractionContext();
  const s = { _id: 'byte-only', _restoreFailureBannerActive: true };
  assert.equal(ctx.consume(s, 'live bytes'), `\x1bclive bytes`);
  assert.equal(s._restoreFailureBannerActive, false);
});

test('the retraction is a no-op when no placeholder/banner is up', () => {
  const { ctx, dismissed } = buildRetractionContext();
  assert.equal(ctx.retract({ _id: 'clean' }), false);
  assert.equal(ctx.retract(null), false);
  assert.deepEqual(dismissed, []);
});

// ===========================================================================

test('_clearRestoreRetryNarration is the single named clearing mechanism', () => {
  const ctx = {};
  vm.runInNewContext(`${fn('_clearRestoreRetryNarration')}\nthis.clear = _clearRestoreRetryNarration;`, ctx);
  const s = { _restoreRetryNarration: { attempt: 1, maxAttempts: 4 } };
  assert.equal(ctx.clear(s), true);
  assert.equal(s._restoreRetryNarration, null);
  assert.equal(ctx.clear(s), false, 'a redundant clear reports "nothing to do"');
  assert.equal(ctx.clear(null), false);
});

// Runs the REAL onSessionRestoreDeferred over a vm context whose collaborators are recorded, so a
// single harness serves both the narration case and the route-retire case.
function buildRestoreDeferredHarness() {
  const state = { sessions: new Map() };
  const cleared = [];
  const bootstrapClears = [];
  const ctx = {
    state, Date, Math, Number, String, clearTimeout() {},
    requestAnimationFrame() {},
    TERMINAL_FULL_RESET: '\x1bc',
    _clearExhaustedResumeBlock() {},
    _applySessionLifecycleState() {},
    _setSessionLifecycleBanner() {},
    _projectSessionParked() {},
    _terminalBufferLooksLikeRestorePlaceholder: () => false,
    _terminalBufferHasMeaningfulContent: () => true,
    _applyServerRestoreStartingPhase() {},
    _setSessionRestoreUiState() {},
    _dismissLoadingOverlay() {},
    _showLoadingOverlay() {},
    _setLoadingOverlayLabel() {},
    sessionLifecycleView: () => ({ state: 'idle' }),
    _clearSessionLifecycle() {},
    _maybeMarkTerminalViewReady() {},
    _terminalRenderCheckFullyRendered() {},
    _terminalWriteTracked() {},
    _forceTerminalPaint() {},
    _clearRestoreRetryNarration: (s) => { cleared.push(s._id); s._restoreRetryNarration = null; return true; },
    // The opts object is created inside the vm realm, so record primitives/keys only -- a
    // cross-realm object can never satisfy deepStrictEqual against a test-realm literal.
    _clearTerminalBootstrapAttempt: (session, id, reason, opts) => {
      bootstrapClears.push({
        session, id, reason,
        keepCold: opts?.keepCold === true,
        optsKeys: opts ? Object.keys(opts).sort() : [],
      });
      return true;
    },
  };
  vm.runInNewContext(`${FRAME_SLOT_SRC}\n${fn('onSessionRestoreDeferred')}\nthis.handle = onSessionRestoreDeferred;`, ctx);
  return { ctx, state, cleared, bootstrapClears };
}

test('the parked/paused (non-starting) restore notice clears a stranded narration', () => {
  const { ctx, state, cleared } = buildRestoreDeferredHarness();
  const s = {
    _id: 'parked', container: makeEl('div'), term: {},
    _restoreRetryNarration: { attempt: 2, maxAttempts: 4, at: Date.now() },
  };
  state.sessions.set('parked', s);
  ctx.handle({ id: 'parked', starting: false, message: 'Session parked after 30 min idle.' });
  assert.deepEqual(cleared, ['parked'],
    'a parked/paused notice ends the retry loop -- a surviving narration pins the cover and the chip');
  assert.equal(s._restoreRetryNarration, null);
});

// A NON-starting
// session-restore-deferred frame is a live defer -- the session's terminal route must be retired
// (no preserveRoute) so the next activation of the tab sends a focused terminal-bootstrap.
test('a non-starting restore-deferred frame retires the route; a starting one does not', () => {
  const { ctx, state, bootstrapClears } = buildRestoreDeferredHarness();

  const deferred = { _id: 'deferred', container: makeEl('div'), term: {} };
  state.sessions.set('deferred', deferred);
  ctx.handle({ id: 'deferred', starting: false });
  assert.equal(bootstrapClears.length, 1, 'exactly one route retire on the non-starting frame');
  assert.equal(bootstrapClears[0].session, deferred, 'the call must carry THE session object');
  assert.deepEqual(
    { id: bootstrapClears[0].id, reason: bootstrapClears[0].reason, keepCold: bootstrapClears[0].keepCold, optsKeys: bootstrapClears[0].optsKeys },
    { id: 'deferred', reason: 'restore-deferred', keepCold: true, optsKeys: ['keepCold'] });

  const starting = { _id: 'starting', container: makeEl('div'), term: {} };
  state.sessions.set('starting', starting);
  ctx.handle({ id: 'starting', starting: true });
  assert.equal(bootstrapClears.length, 1, 'a STARTING frame is a restore in flight -- the live route stays');
});

// ===========================================================================

function buildChipContext(session) {
  const ctx = {
    Date, Number, String, Math, setInterval: () => 1, clearInterval() {}, clearTimeout() {},
    window: {
      TerminalBootstrapClient: {
        terminalBootstrapChipState: ({ retryable, retryCount, budget }) => ({
          exhausted: retryable === true && Number(retryCount || 0) >= Number(budget || 6),
          text: 'Terminal sync unavailable - Retry',
        }),
      },
      TERMINAL_BOOTSTRAP_RETRY_BUDGET: 6,
      ResumeState: { STATES: { SPAWNING: 'spawning', STALLED: 'stalled' } },
    },
    _restoreRetryLabel: ({ attempt, maxAttempts } = {}) => ((attempt > 0 && maxAttempts > 0)
      ? `Preparing session… retry ${attempt} of ${maxAttempts}`
      : 'Preparing session…'),
    _resumeLoadingText: () => 'Resuming session…',
    _retryTerminalBootstrapFromUi() {},
    _retryBlockedResume() {},
    _startFreshSessionForResumeLoading() {},
    document: { createElement: (tag) => makeEl(tag) },
  };
  vm.runInNewContext(
    `${fnFrom(runtime20, '_renderResumeChipFlyout')}\nthis.flyout = _renderResumeChipFlyout;`,
    ctx,
  );
  return ctx;
}

test('the flyout detail agrees with the chip -- refused first, then narration', () => {
  const ctx = buildChipContext();
  // A fresh chip per case: the real DOM's `flyout.innerHTML = ''` resets the subtree, which the
  // lightweight element stub here does not model.
  function renderInto(session) {
    const chip = makeEl('div');
    const flyout = makeEl('div');
    flyout.className = 'resume-chip-flyout';
    chip.appendChild(flyout);
    ctx.flyout(session, chip, { state: 'spawning' });
    return flyout.querySelector('.resume-chip-flyout-text').textContent;
  }

  const refusedSession = {
    _resumeInputRefusedUntil: Date.now() + 5000,
    _restoreRetryNarration: { attempt: 1, maxAttempts: 4 },
    _terminalBootstrapPending: true,
  };
  assert.equal(renderInto(refusedSession), 'Still resuming - key not sent');

  const narratingSession = {
    _resumeInputRefusedUntil: 0,
    _restoreRetryNarration: { attempt: 2, maxAttempts: 4 },
    _terminalBootstrapPending: true,
  };
  assert.equal(
    renderInto(narratingSession),
    'Preparing session… retry 2 of 4',
    'with nothing refused, the narration still beats the generic bootstrap copy',
  );

  const bootstrapSession = {
    _resumeInputRefusedUntil: 0,
    _restoreRetryNarration: null,
    _terminalBootstrapPending: true,
    _terminalBootstrapRetryable: true,
    _terminalBootstrapRetryCount: 9,
  };
  assert.match(
    renderInto(bootstrapSession),
    /Terminal synchronization paused/,
    'an exhausted bootstrap is its own terminal failure and still owns the copy',
  );
});

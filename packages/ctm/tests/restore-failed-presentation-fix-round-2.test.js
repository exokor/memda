'use strict';

// The bug this file pins:
// s._restoreRetryNarration was never cleared on the TERMINAL (non-retryable) exits
// from the retry loop, and an earlier change made the resume chip a consumer of it. Consequences fixed here:
//  (1) after a terminal failure the chip kept reading "Preparing session… retry 3 of 3" beside
//      the red banner / exhausted card.
//  (2) the degrade tick's narration branch never degraded/dismissed while narration was set, so a
//      STRANDED narration (the terminating notice never arrives -- e.g. a socket drop mid-retry)
//      would pin any later cover for that session with no escape hatch.
// Fix: clear the narration on every terminal exit (exhausted delegate, red-banner, server-
// deterministic block, socket reconnect), and bound the degrade tick itself so a narration older
// than `max(1, maxAttempts) * 60_000`ms falls through to the normal degrade/dismiss path.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { webcrypto } = require('node:crypto');
const { readDashboardClientSource } = require('./helpers/dashboard-client-source');
const { extractFunctionSource } = require('./helpers/source-slice');
const ResumeState = require('../public/js/resume-state.js');
const { terminalBootstrapChipState } = require('../public/js/terminal-bootstrap-client');
const PrivateStateScope = require('../public/js/private-state-scope');
const RootPrivateStateRuntime = require('../public/js/root-private-state-runtime');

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

// Extracts the `ws.onopen = () => { ... };` arrow-function block verbatim from the live source
// (same anchor terminal-bootstrap-client-wiring.test.js uses).
function arrowBlockSourceFrom(source, anchorText) {
  const start = source.indexOf(anchorText);
  assert.ok(start >= 0, `${anchorText} not found`);
  const braceStart = source.indexOf('{', start);
  let depth = 0;
  for (let index = braceStart; index < source.length; index += 1) {
    if (source[index] === '{') depth += 1;
    else if (source[index] === '}' && --depth === 0) return source.slice(start, index + 1);
  }
  throw new Error('unterminated arrow block');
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
  };
  return el;
}

// ===========================================================================================
// (a)/(b): onSessionRestoreFailed clears the narration on BOTH terminal exits.
// ===========================================================================================
function buildFailedHandlerContext(overrides) {
  const state = { sessions: new Map() };
  const resumeBlockedCalls = [];
  const ctx = Object.assign({
    window: {},
    state,
    TERMINAL_FULL_RESET: '\x1bc',
    clearTimeout() {},
    _clearSessionRestoreUiState() {},
    _dismissLoadingOverlay() {},
    _showLoadingOverlay(s, opts) {
      if (!s.container.querySelector('.snapshot-loading-overlay')) {
        const overlay = makeEl('div');
        overlay.className = 'snapshot-loading-overlay';
        const label = makeEl('span');
        label.className = 'snapshot-loading-text';
        overlay.appendChild(label);
        s.container.appendChild(overlay);
      }
    },
    _terminalWriteTracked(s, data, source, done) { if (done) done(); },
    _forceTerminalPaint() {},
    _terminalRenderCheckFullyRendered() {},
    _applyServerRestoreStartingPhase() {},
    _setSessionRestoreUiState() {},
    _clearSessionLifecycle() {},
    onSessionResumeBlocked(msg) { resumeBlockedCalls.push(msg); },
  }, overrides || {});
  vm.runInNewContext(
    [
      fn('_restoreFailureIsRetryable'),
      fn('_restoreRetrySuffix'), // shared suffix helper _restoreRetryLabel now calls
      fn('_restoreRetryLabel'),
      fn('_setLoadingOverlayLabel'),
      // The exhausted branch now also requires a mountable card
      // (RESUME_BLOCKED_COPY entry + container) and retracts via the named helper.
      fn('_clearRestoreRetryNarration'),
      constStatement('RESUME_BLOCKED_COPY_EXHAUSTED_CODES'),
      constStatement('RESUME_BLOCKED_COPY'),
      fn('onSessionRestoreFailed'),
      'this.handle = onSessionRestoreFailed;',
    ].join('\n'),
    ctx,
  );
  return { ctx, state, resumeBlockedCalls };
}

test('onSessionRestoreFailed clears a stranded narration before delegating an exhausted code', () => {
  const { ctx, state, resumeBlockedCalls } = buildFailedHandlerContext();
  const s = {
    _id: 's-exhausted', container: makeEl('div'), term: {},
    _restoreRetryNarration: { attempt: 3, maxAttempts: 3, code: 'x', at: Date.now() },
  };
  state.sessions.set('s-exhausted', s);
  ctx.handle({ id: 's-exhausted', retryable: false, code: 'session_setup_failed', message: 'nope' });
  assert.equal(s._restoreRetryNarration, null);
  assert.equal(resumeBlockedCalls.length, 1);
});

test('onSessionRestoreFailed clears a stranded narration on the terminal red-banner path', () => {
  const { ctx, state } = buildFailedHandlerContext();
  const s = {
    _id: 's-banner', container: makeEl('div'), term: {},
    _restoreRetryNarration: { attempt: 2, maxAttempts: 3, code: 'x', at: Date.now() },
  };
  state.sessions.set('s-banner', s);
  ctx.handle({ id: 's-banner', retryable: false, code: 'some_unmapped_code', message: 'boom' });
  assert.equal(s._restoreRetryNarration, null);
});

test('the retryable branch stamps `at` on the narration (needed for the bounded self-heal)', () => {
  const { ctx, state } = buildFailedHandlerContext();
  const s = { _id: 's-stamp', container: makeEl('div'), term: {} };
  state.sessions.set('s-stamp', s);
  const before = Date.now();
  ctx.handle({ id: 's-stamp', retryable: true, attempt: 1, maxAttempts: 3, code: 'x' });
  const after = Date.now();
  assert.ok(s._restoreRetryNarration.at >= before && s._restoreRetryNarration.at <= after,
    'narration.at must be stamped with Date.now() at creation');
});

// ===========================================================================================
// (c): onSessionResumeBlocked (server-authoritative deterministic block) also clears it.
// ===========================================================================================
test('onSessionResumeBlocked clears a stranded narration', () => {
  const clearLifecycleCalls = [];
  const ctx = {
    state: { sessions: new Map() },
    clearTimeout() {},
    _applySessionLifecycleState() {},
    _clearSessionLifecycle: (s, family) => clearLifecycleCalls.push(family),
    _setSessionLifecycleBanner() {},
    _clearSessionRestoreUiState() {},
    _syncTerminalInputOwnership() {},
    _renderResumeBlockedOverlay() { return true; },
    onSessionRestoreFailed() { assert.fail('a known blocked code must render its own card'); },
  };
  vm.runInNewContext(
    `${fn('_clearRestoreRetryNarration')}\n${fnFrom(runtime20, '_resumeBlockedFactsOf')}\n${fnFrom(runtime20, 'onSessionResumeBlocked')}\nthis.handle = onSessionResumeBlocked;`,
    ctx,
  );
  const s = {
    _id: 's-blocked', container: {},
    _restoreRetryNarration: { attempt: 1, maxAttempts: 3, code: 'x', at: Date.now() },
  };
  ctx.state.sessions.set('s-blocked', s);
  ctx.handle({ id: 's-blocked', code: 'resume_no_output', message: 'no output' });
  assert.equal(s._restoreRetryNarration, null);
});

// ===========================================================================================
// (d): a socket reconnect (ws.onopen) clears the narration for every known session.
// ===========================================================================================
test('ws.onopen clears narration only for the captured current root lease and socket', async () => {
  const block = arrowBlockSourceFrom(rawHtml, 'ws.onopen = () => {');
  // The bare assignment is now the named _clearRestoreRetryNarration helper,
  // so this anchors on the call and proves the effect behaviourally with the REAL helper below.
  assert.match(block, /_clearRestoreRetryNarration\(s\)/,
    'ws.onopen must clear the narration -- verified behaviourally below');
  const ws = {};
  const state = { ws, sessions: new Map() };
  const window = { _ws: ws, MemdaSession: { reconcilePromptOutbox() {}, drainPromptOutboxes() {} } };
  const scope = PrivateStateScope.createPrivateStateScope({
    // The private scope reads auth + manifest in ONE atomic request.
    fetch: async url => url === '/api/auth/identity'
      ? { ok: true, status: 200, json: async () => ({ ok: true, auth: { authenticated: true, isLoopback: false,
        source: 'microsoft-owner-session', principal: { kind: 'owner' }, ownerSessionId: 'restore-owner', ownerGeneration: 4 },
        manifest: { ok: true, instanceId: 'restore-instance', identity: { instanceId: 'restore-instance' } } }) }
      : { ok: true, status: 200, json: async () => ({ ok: true, instanceId: 'restore-instance', identity: { instanceId: 'restore-instance' } }) },
    location: { origin: 'https://restore-test.example' }, crypto: webcrypto,
    storage: { getItem: () => null, setItem() {}, removeItem() {} },
  });
  const runtime = RootPrivateStateRuntime.createRootPrivateStateRuntime({
    window,
    desktopAccess: { prepareDesktopAccess: async () => ({ mode: 'owner' }), getRawFetch: () => async () => null },
    scopeApi: { createPrivateStateScope: () => scope },
  });
  const lease = await runtime.prepare();
  const ownsSocket = () => runtime.isCurrent(lease) && state.ws === ws && window._ws === ws;
  const ctx = {
    state,
    window,
    ownsSocket,
    _clearServerPhaseCopy() {},
    qpRevalidateStaleDraft() {},
  };
  vm.runInNewContext(`${fn('_clearRestoreRetryNarration')}\nconst ws = {}; ${block}; this.onopen = ws.onopen;`, ctx);
  const s1 = { _id: 's1', _restoreRetryNarration: { attempt: 1, maxAttempts: 3, code: 'x', at: Date.now() } };
  const s2 = { _id: 's2', _restoreRetryNarration: null };
  ctx.state.sessions.set('s1', s1);
  ctx.state.sessions.set('s2', s2);
  ctx.onopen();
  assert.equal(s1._restoreRetryNarration, null);
  assert.equal(s2._restoreRetryNarration, null);

  runtime.retire();
  const staleNarration = { attempt: 2, maxAttempts: 3, code: 'private-stale', at: Date.now() };
  state.sessions.set('s1', { _id: 's1', _restoreRetryNarration: staleNarration });
  ctx.onopen();
  assert.deepEqual(state.sessions.get('s1')._restoreRetryNarration, staleNarration,
    'a stale lease/socket callback cannot clear the next owner’s presentation state');
});

// ===========================================================================================
// End-to-end: the resume chip never narrates a retry after a terminal failure.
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

test('the chip never reads "retry" after a terminal (non-retryable) failure', () => {
  const { ctx, state } = buildFailedHandlerContext();
  const s = {
    _id: 's-chip-terminal', container: makeEl('div'), term: {},
    _restoreRetryNarration: { attempt: 3, maxAttempts: 3, code: 'x', at: Date.now() },
  };
  state.sessions.set('s-chip-terminal', s);
  ctx.handle({ id: 's-chip-terminal', retryable: false, code: 'some_unmapped_code', message: 'boom' });
  assert.equal(s._restoreRetryNarration, null);

  const chip = renderChip(s);
  const textEl = chip.querySelector('.resume-chip-text');
  assert.doesNotMatch(textEl.textContent, /retry/i,
    `the chip must not narrate a retry once the loop has terminated; got ${JSON.stringify(textEl.textContent)}`);
  assert.equal(textEl.textContent, 'fallback chip text');
});

// ===========================================================================================
// On the state-sync/keyframe bootstrap route,
// `bootstrapUnavailable` used to be checked BEFORE `_restoreRetryNarration`, so a live retry
// narration was permanently masked by "Synchronizing terminal…" -- confirmed live by a
// verifier, which never once saw "retry N of" text through this route even though the server's
// retry wire contract landed correctly every time. Fixed precedence: narration wins whenever it
// exists AND the bootstrap retry budget is not yet exhausted; an exhausted bootstrap still shows
// its own "unavailable - Retry" text regardless of narration (a DIFFERENT failure).
// Uses the REAL terminalBootstrapChipState (not a stub) so `exhausted` is genuinely computed.
// ===========================================================================================
test('retry narration wins over the bootstrap "Synchronizing terminal…" text while the bootstrap retry budget is not exhausted', () => {
  const s = {
    _id: 's-chip-bootstrap-pending', container: makeEl('div'), term: {},
    _terminalBootstrapPending: true,
    _terminalBootstrapRetryable: false,
    _terminalBootstrapRetryCount: 0,
    _restoreRetryNarration: { attempt: 1, maxAttempts: 4, code: 'launch_preflight_unavailable', at: Date.now() },
  };
  const chip = renderChip(s, {
    window: {
      ResumeState: { STATES: ResumeState.STATES },
      TerminalBootstrapClient: { terminalBootstrapChipState },
      TERMINAL_BOOTSTRAP_RETRY_BUDGET: 5,
    },
  });
  const textEl = chip.querySelector('.resume-chip-text');
  assert.match(textEl.textContent, /retry 1 of/,
    `bootstrap-pending must not mask a live retry narration; got ${JSON.stringify(textEl.textContent)}`);
});

test('an exhausted bootstrap retry budget wins over a (stale) retry narration', () => {
  const s = {
    _id: 's-chip-bootstrap-exhausted', container: makeEl('div'), term: {},
    _terminalBootstrapPending: true,
    _terminalBootstrapRetryable: true,
    _terminalBootstrapRetryCount: 5,
    // A narration present but the bootstrap ladder itself already exhausted is a DIFFERENT,
    // more terminal failure than the launch-plan retry loop -- it must win.
    _restoreRetryNarration: { attempt: 2, maxAttempts: 4, code: 'launch_preflight_unavailable', at: Date.now() },
  };
  const chip = renderChip(s, {
    window: {
      ResumeState: { STATES: ResumeState.STATES },
      TerminalBootstrapClient: { terminalBootstrapChipState },
      TERMINAL_BOOTSTRAP_RETRY_BUDGET: 5,
    },
  });
  const textEl = chip.querySelector('.resume-chip-text');
  assert.equal(textEl.textContent, 'Terminal sync unavailable - Retry',
    `an exhausted bootstrap ladder must win over any retry narration; got ${JSON.stringify(textEl.textContent)}`);
});

// ===========================================================================================
// (e): the bounded degrade tick self-heals a stranded narration; a fresh one still narrates.
// Real resume-state pipeline (public/js/resume-state.js + the real _resumeSignalsForSession/
// _resumeStateForSession), the same technique as the earlier narration tests.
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
    _clientAgentTypeForSession: () => 'claude',
    normalizeLiveSessionStatus: (v) => v || '',
    _resumeWaitAffordanceEnabled: () => false,
    _syncTerminalInputOwnership: () => {},
    _observeResumeInputEdges: () => {},
    _clearSessionRestoreUiState: () => {},
    // The non-retryable path writes the honest banner through
    // the real terminal write helpers; give the harness the ones it needs (tests that keep the
    // cover mounted set `s.term = null` and never reach them).
    TERMINAL_FULL_RESET: '\x1bc',
    _terminalWriteTracked: (s, data, source, done) => { if (done) done(); },
    _forceTerminalPaint: () => {},
    _terminalRenderCheckFullyRendered: () => {},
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
      fn('_showLoadingOverlay'),
      // The narration carrier moved out of _showLoadingOverlay to module scope, so the
      // cover-teardown chokepoint can hand a still-pending narration over. _degradeTick and every
      // mount path call these by name now.
      fn('_narrationStaleVerdict'),
      fn('_runStaleNarrationSelfHeal'),
      fn('_armNarrationStaleWatchdog'),
      // (f4): opt-in install of the REAL cover-teardown chokepoint (the harness otherwise
      // stubs it just to record the call), declared after that stub so the function declaration
      // wins in the vm global. The real one needs the rest of the dismiss ladder in scope.
      ...(overrides && overrides.realDismissOverlay === true ? [
        constStatement('DISMISS_AUTHORITIES'),
        constStatement('LIFECYCLE_COVER_FAMILY'),
        fnFrom(sessionCommandsSrc, '_resumeClientSessionId'),
        fn('_loadingOverlayDismissAuthority'),
        fn('_recordOverlayDismiss'),
        fn('_dismissLoadingOverlay'),
        'this.dismissOverlay = _dismissLoadingOverlay;',
      ] : []),
      fn('onSessionRestoreFailed'),
      'this.showLoadingOverlay = _showLoadingOverlay;',
      'this.handleFailed = onSessionRestoreFailed;',
    ].join('\n'),
    ctx,
  );
  return { ctx, state, calls };
}

// A test that a FRESH narration still re-arms and
// narrates 'Still preparing…' once lived here too -- a normalised-body duplicate of an
// earlier test (same attempt/maxAttempts/code fixture, same dismiss/overlay/timer
// assertions) — deleted here; its one non-duplicate assertion
// (`s._restoreRetryNarration` survives the tick) was merged into that earlier test,
// so only the stale narration test is kept here.

test('a STALE narration (older than maxAttempts*60s) falls through to the normal degrade/dismiss path and is cleared', () => {
  const { ctx, state, calls } = buildShowLoadingOverlayIntegrationContext();
  const s = { _id: 's-stale', container: makeEl('div'), term: {} };
  s._terminalBootstrapPending = false;
  s._stateSyncSequenceSocketGeneration = 0;
  state.sessions.set('s-stale', s);

  // Mount with an empty buffer (same as the FRESH case) so the full cover -- not the
  // chip-only path -- is what's under test.
  ctx.handleFailed({ id: 's-stale', retryable: true, attempt: 2, maxAttempts: 2, code: 'x' });
  assert.equal(calls.timers.length, 1);
  // Backdate the narration well past the bound (maxAttempts=2 -> 120_000ms) without waiting.
  s._restoreRetryNarration.at = Date.now() - 121000;
  // Force the normal degrade path's dismiss condition (`!s.term || ...`) deterministically --
  // any of its OR'd conditions is sufficient; the terminal process is simply gone by now.
  s.term = null;

  calls.timers[calls.timers.length - 1].fn();

  assert.equal(s._restoreRetryNarration, null, 'the stale narration must be cleared so it cannot pin a later cover');
  assert.equal(calls.dismiss.length, 1, 'the normal degrade/dismiss path must run once the narration is stale');
});

// ===========================================================================================
// (f) The narration conversion must be reachable WITHOUT a cover.
// A content-present session never mounts the full cover, so `_degradeTick` --
// whose first line bails without one -- can never run its narration branch for it. The retryable
// notice therefore arms a bounded per-session watchdog (`s._restoreNarrationStaleTimer`) from the
// chip-only branch of `_showLoadingOverlay`, firing at the same staleness deadline and running the
// same conversion. These three tests pin that contract: it arms and converts, a terminating
// notice retracts it, and the covered path keeps its single 15 s tick with no watchdog at all.
//
// Content-present is driven through the REAL resume-state pipeline (the same `hasContentNow`
// derivation keys on): `promptPreviews` -> `hasHistorySnapshot` -> `hasHistory` with
// `_terminalBufferHasMeaningfulContent()` false, i.e. exactly a session whose prior conversation is
// on screen while the provider retries.
// ===========================================================================================
function contentPresentSession(id) {
  const s = { _id: id, container: makeEl('div'), term: {} };
  s._terminalBootstrapPending = false;
  s._stateSyncSequenceSocketGeneration = 0;
  s.promptPreviews = [{ text: 'prior turn' }];
  return s;
}

test('(f1) a cover-less retryable failure arms the watchdog and converts once the window passes', () => {
  const bannerWrites = [];
  const { ctx, state, calls } = buildShowLoadingOverlayIntegrationContext({
    // Capture the honest banner instead of letting the harness discard it.
    _terminalWriteTracked: (sess, data, source, done) => { bannerWrites.push({ data, source }); if (done) done(); },
  });
  const s = contentPresentSession('s-watchdog');
  state.sessions.set('s-watchdog', s);

  ctx.handleFailed({ id: 's-watchdog', retryable: true, attempt: 1, maxAttempts: 2, code: 'launch_timeout' });

  assert.equal(s.container.querySelector('.snapshot-loading-overlay'), null,
    'the chip-only path must never mount the cover for a content-present session');
  const watchdogId = s._restoreNarrationStaleTimer;
  assert.ok(watchdogId, 'the cover-less path must arm the bounded staleness watchdog');
  const watchdog = calls.timers.find((t) => t.id === watchdogId);
  assert.ok(watchdog, 'the watchdog must be a real scheduled timer');
  assert.ok(watchdog.ms > 0 && watchdog.ms <= 120000,
    `the watchdog must be armed for the remaining staleness window (maxAttempts=2 -> <=120s); got ${watchdog.ms}`);
  assert.equal(calls.dismiss.length, 0, 'a retryable notice must never dismiss anything');

  // Backdate the narration past the bound instead of waiting out the window.
  s._restoreRetryNarration.at = Date.now() - 121000;
  watchdog.fn();

  assert.equal(s._restoreRetryNarration, null, 'must retract the stranded narration');
  assert.equal(s.needsAttach, true, 'must route the session to the honest failure state');
  assert.equal(s._restoreNarrationStaleTimer, null, 'a fired watchdog must not leave its handle behind');
  assert.ok(bannerWrites.some((w) => String(w.data).includes('Terminal restore failed')),
    'must paint the honest failure banner');
  assert.equal(calls.dismiss.length, 1, 'the conversion runs exactly once');
});

test('(f2) a terminating notice before the window retracts the cover-less watchdog, so the conversion never runs', () => {
  const { ctx, state, calls } = buildShowLoadingOverlayIntegrationContext();
  const s = contentPresentSession('s-watchdog-cleared');
  state.sessions.set('s-watchdog-cleared', s);

  ctx.handleFailed({ id: 's-watchdog-cleared', retryable: true, attempt: 1, maxAttempts: 2, code: 'launch_timeout' });
  const watchdogId = s._restoreNarrationStaleTimer;
  assert.ok(watchdogId, 'precondition: the cover-less watchdog is armed');
  const scheduled = calls.timers.find((t) => t.id === watchdogId);

  // The retry loop is over (a terminal, non-retryable failure): the narration is retracted, and
  // its watchdog must go with it.
  ctx.handleFailed({ id: 's-watchdog-cleared', retryable: false, code: 'some_unmapped_code', message: 'boom' });

  assert.equal(s._restoreRetryNarration, null, 'the terminal path retracts the narration');
  assert.equal(s._restoreNarrationStaleTimer, null, 'the terminal path must retract the watchdog handle');
  assert.equal(calls.timers.some((t) => t.id === watchdogId), false,
    'clearTimeout must have been called for the armed watchdog');
  assert.equal(s.needsAttach, true, 'the terminal path itself owns the honest failure state');
  assert.equal(calls.dismiss.length, 1, 'exactly one conversion ran (the terminal notice)');

  // Belt and suspenders: even the retracted handle is inert if something ever still ran it -- it
  // no longer names the current narration, so it cannot convert a second time.
  scheduled.fn();
  assert.equal(calls.dismiss.length, 1, 'a retracted watchdog must not run the conversion');
});

test('(f3) with a cover mounted no watchdog is armed -- the 15 s tick owns the conversion, and it runs exactly once', () => {
  const { ctx, state, calls } = buildShowLoadingOverlayIntegrationContext();
  const s = { _id: 's-covered', container: makeEl('div'), term: {} };
  s._terminalBootstrapPending = false;
  s._stateSyncSequenceSocketGeneration = 0;
  state.sessions.set('s-covered', s);

  ctx.handleFailed({ id: 's-covered', retryable: true, attempt: 2, maxAttempts: 2, code: 'x' });

  assert.ok(s.container.querySelector('.snapshot-loading-overlay'), 'a content-free session still gets the cover');
  assert.ok(!s._restoreNarrationStaleTimer, 'the covered path must never arm the cover-less watchdog');
  assert.equal(calls.timers.length, 1, 'exactly one timer (the 15 s degrade tick) is scheduled');

  // Stale by now, and the terminal process is gone, so the tick converts through.
  s._restoreRetryNarration.at = Date.now() - 121000;
  s.term = null;
  calls.timers[0].fn();

  assert.equal(s.needsAttach, true, 'the covered path still self-heals through the conversion');
  assert.equal(calls.dismiss.length, 1, 'the watchdog and the tick must never both run the conversion');
  assert.ok(!s._restoreNarrationStaleTimer, 'the covered path never arms a watchdog');
});

test('(f4) a cover DISMISSAL hands a still-pending narration to the cover-less watchdog', () => {
  const { ctx, state, calls } = buildShowLoadingOverlayIntegrationContext({
    realDismissOverlay: true,
    // The real store renderer tears the cover element down synchronously when the lifecycle leaves
    // the cover family (_applySessionLifecycleCover, index.html:3653-3657). The harness runs no
    // store, so model that one effect -- the assertions below are about what the chokepoint does
    // around it, not about the renderer.
    _clearSessionLifecycle: (sess, family) => {
      calls.clearLifecycle.push(family);
      sess.container.querySelector('.snapshot-loading-overlay')?.remove();
    },
    _presentationStore: { getSessionState: () => null, updateSessionPresentation: () => {} },
  });
  // Reproduces the release flake (restart-resume-narration-detail.spec.js): the retryable
  // notice mounts the cover and arms the 15 s _degradeTick as the narration's carrier...
  const s = { _id: 's-dismiss-handoff', container: makeEl('div'), term: {} };
  s._terminalBootstrapPending = false;
  s._stateSyncSequenceSocketGeneration = 0;
  state.sessions.set('s-dismiss-handoff', s);

  ctx.handleFailed({ id: 's-dismiss-handoff', retryable: true, attempt: 1, maxAttempts: 2, code: 'launch_timeout' });

  assert.ok(s.container.querySelector('.snapshot-loading-overlay'), 'precondition: a content-free session mounts the cover');
  assert.ok(!s._restoreNarrationStaleTimer, 'precondition: the covered path arms the tick, not the watchdog');
  assert.equal(calls.timers.length, 1, 'precondition: exactly one timer -- the 15 s degrade tick');

  // ...then a server session-list broadcast re-stamps the restore flags false (onSessionsList,
  // index.html:24555-24556), so the session derives as settled, and readiness dismisses the cover
  // (runtime-03.js:297 <- index.html:24686). That dismissal cancelled the tick -- and before this
  // fix it left the narration with no carrier at all: the chip pinned "retry a of N" forever and
  // the session never reached needsAttach.
  s._restoreDeferredStarting = false;
  s._restoreResuming = false;
  s._restoreStarting = false;
  ctx.dismissOverlay(s);

  assert.equal(s.container.querySelector('.snapshot-loading-overlay'), null, 'the dismissal removed the cover');
  assert.equal(calls.timers.some((t) => t.ms === 15000), false, 'the dismissed tick was cancelled');
  const watchdogId = s._restoreNarrationStaleTimer;
  assert.ok(watchdogId, 'the pending narration must be handed to the cover-less watchdog');
  const watchdog = calls.timers.find((t) => t.id === watchdogId);
  assert.ok(watchdog, 'the hand-off must be a real scheduled timer');
  assert.ok(watchdog.ms > 0 && watchdog.ms <= 120000,
    `the hand-off must carry the remaining window (maxAttempts=2 -> <=120s); got ${watchdog.ms}`);

  // ...and the handed-over carrier still converts through the same path.
  s._restoreRetryNarration.at = Date.now() - 121000;
  watchdog.fn();

  assert.equal(s._restoreRetryNarration, null, 'must retract the stranded narration');
  assert.equal(s.needsAttach, true, 'must route the session to the honest failure state');
  assert.equal(s._restoreNarrationStaleTimer, null, 'a fired watchdog must not leave its handle behind');
});

test('(f5) the third cover-less mount path (settled LIVE session) arms the watchdog and never mounts a cover', () => {
  const { ctx, state, calls } = buildShowLoadingOverlayIntegrationContext({
    realDismissOverlay: true,
    _clearSessionLifecycle: () => {},
    _presentationStore: { getSessionState: () => null, updateSessionPresentation: () => {} },
  });
  // A session whose provider already reported the resume READY (schema-v2 projection phase 'ready')
  // but which is not AWAITING_USER: state LIVE, so the chip-only branch (which arms the
  // watchdog itself) does not take it and neither does the cover path. Content comes through the
  // real predicate (promptPreviews -> hasHistorySnapshot).
  const s = contentPresentSession('s-settled-third-path');
  s.resume = { schemaVersion: 2, phase: 'ready', generation: 1 };
  state.sessions.set('s-settled-third-path', s);

  ctx.handleFailed({ id: 's-settled-third-path', retryable: true, attempt: 1, maxAttempts: 2, code: 'launch_timeout' });

  assert.equal(s.container.querySelector('.snapshot-loading-overlay'), null,
    'a content-present session never gets the blocking cover on this path either');
  assert.ok(s._restoreNarrationStaleTimer, 'the third cover-less mount path must arm the carrier');
});

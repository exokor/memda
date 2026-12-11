'use strict';

// The server stamps
// `retryable/code/attempt/maxAttempts` on every session-restore-failed payload. The
// client must branch on `retryable` (NEVER message text): a retryable failure keeps the single
// loading cover up with a "Preparing session... retry a of N" narration instead of painting the
// red "Terminal restore failed." banner, an exhausted deterministic code routes to the
// resume-blocked card, and a painted banner is retractable -- the next live output/restore
// notice forces a full terminal reset instead of appending under stale red lines.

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

function fn(name) {
  return extractFunctionSource(html, name, { kind: 'function' }).text;
}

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
    tagName: tag,
    className: '',
    textContent: '',
    children: [],
    parentNode: null,
    onclick: null,
    appendChild(child) { child.parentNode = this; this.children.push(child); return child; },
    insertBefore(child, before) {
      child.parentNode = this;
      const index = this.children.indexOf(before);
      if (index < 0) this.children.push(child); else this.children.splice(index, 0, child);
      return child;
    },
    remove() {
      if (!this.parentNode) return;
      this.parentNode.children = this.parentNode.children.filter((c) => c !== this);
      this.parentNode = null;
    },
    setAttribute() {},
    querySelector(selector) {
      const cls = selector.replace(/^\./, '');
      for (const child of this.children) {
        if (String(child.className || '').split(/\s+/).includes(cls)) return child;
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
      el.className = String(el.className || '').split(/\s+/).filter((value) => value && !removed.has(value)).join(' ');
    },
    contains(cls) { return String(el.className || '').split(/\s+/).includes(cls); },
  };
  Object.defineProperty(el, 'firstChild', { get: () => el.children[0] || null });
  Object.defineProperty(el, 'innerHTML', {
    set(value) { if (value === '') el.children = []; },
    get() { return ''; },
  });
  return el;
}

// -------------------------------------------------------------------------------------------
// _restoreFailureIsRetryable branches only on `retryable`/`code`, never message text.
// -------------------------------------------------------------------------------------------
test('_restoreFailureIsRetryable table', () => {
  const ctx = { window: {} };
  vm.runInNewContext(`${fn('_restoreFailureIsRetryable')}\nthis.isRetryable = _restoreFailureIsRetryable;`, ctx);
  assert.equal(ctx.isRetryable({ retryable: true }), true);
  assert.equal(ctx.isRetryable({ retryable: true, code: 'x' }), true);
  assert.equal(ctx.isRetryable({ retryable: false }), false);
  assert.equal(ctx.isRetryable({ retryable: false, code: 'x' }), false, 'explicit false always wins over code');
  assert.equal(ctx.isRetryable({ code: 'launch_timeout' }), true, 'no retryable flag + known code => retryable (old server)');
  assert.equal(ctx.isRetryable({ code: '' }), false, 'no retryable flag + empty code => not retryable');
  assert.equal(ctx.isRetryable({}), false, 'no retryable flag + no code => not retryable');
  assert.equal(ctx.isRetryable(null), false);
  assert.equal(ctx.isRetryable(undefined), false);
  // never on message text
  assert.equal(ctx.isRetryable({ retryable: false, message: 'will retry shortly' }), false);
  assert.equal(ctx.isRetryable({ retryable: true, message: 'gave up' }), true);
});

test('_ctmRestoreFailureIsRetryable is exported on window', () => {
  assert.match(rawHtml, /window\._ctmRestoreFailureIsRetryable\s*=\s*_restoreFailureIsRetryable;/);
});

// -------------------------------------------------------------------------------------------
// onSessionRestoreFailed: build a context with the real handler + real helpers, stub everything
// it calls out to so we can observe exactly what it does (or, critically, does NOT do).
// -------------------------------------------------------------------------------------------
function buildFailedHandlerContext(overrides) {
  const dismissCalls = [];
  const showOverlayCalls = [];
  const writeCalls = [];
  const resumeBlockedCalls = [];
  const state = { sessions: new Map() };
  const ctx = Object.assign({
    window: {},
    state,
    TERMINAL_FULL_RESET: '\x1bc',
    clearTimeout() {},
    _clearSessionRestoreUiState() {},
    _applyServerRestoreStartingPhase() {},
    _setSessionRestoreUiState() {},
    _clearSessionLifecycle() {},
    _dismissLoadingOverlay(s) { dismissCalls.push(s._id); },
    _showLoadingOverlay(s, opts) {
      showOverlayCalls.push({ id: s._id, opts });
      if (!s.container.querySelector('.snapshot-loading-overlay')) {
        const overlay = makeEl('div');
        overlay.className = 'snapshot-loading-overlay';
        const label = makeEl('span');
        label.className = 'snapshot-loading-text';
        overlay.appendChild(label);
        s.container.appendChild(overlay);
      }
    },
    _terminalWriteTracked(s, data, source, done) { writeCalls.push({ id: s._id, data, source }); if (done) done(); },
    _forceTerminalPaint() {},
    _terminalRenderCheckFullyRendered() {},
    onSessionResumeBlocked(msg) { resumeBlockedCalls.push(msg); },
  }, overrides || {});
  vm.runInNewContext(
    [
      fn('_restoreFailureIsRetryable'),
      fn('_restoreRetrySuffix'), // shared suffix helper _restoreRetryLabel now calls
      fn('_restoreRetryLabel'),
      fn('_setLoadingOverlayLabel'),
      // onSessionRestoreFailed's exhausted branch now also requires a
      // mountable card (RESUME_BLOCKED_COPY entry + container) and retracts the narration
      // through the named _clearRestoreRetryNarration helper.
      fn('_clearRestoreRetryNarration'),
      constStatement('RESUME_BLOCKED_COPY_EXHAUSTED_CODES'),
      constStatement('RESUME_BLOCKED_COPY'),
      fn('onSessionRestoreFailed'),
      'this.handle = onSessionRestoreFailed;',
    ].join('\n'),
    ctx,
  );
  return { ctx, state, dismissCalls, showOverlayCalls, writeCalls, resumeBlockedCalls };
}

test('retryable:true keeps the cover, never writes/dismisses, narrates the attempt', () => {
  const { ctx, state, dismissCalls, showOverlayCalls, writeCalls, resumeBlockedCalls } = buildFailedHandlerContext();
  const container = makeEl('div');
  const s = {
    _id: 's1',
    container,
    term: {},
    needsAttach: 'sentinel-needs-attach',
    _restorePlaceholderActive: 'sentinel-placeholder',
    _restoreStartupNoticeActive: 'sentinel-startup-notice',
  };
  state.sessions.set('s1', s);

  ctx.handle({ id: 's1', retryable: true, code: 'launch_timeout', attempt: 2, maxAttempts: 5, message: 'still trying' });

  assert.equal(dismissCalls.length, 0, 'must never dismiss the cover for a retryable failure');
  assert.equal(writeCalls.length, 0, 'must never write the red banner for a retryable failure');
  assert.equal(resumeBlockedCalls.length, 0);
  assert.equal(s.needsAttach, 'sentinel-needs-attach', 'needsAttach must be untouched');
  assert.equal(s._restorePlaceholderActive, 'sentinel-placeholder', 'placeholder flags must be untouched');
  assert.equal(s._restoreStartupNoticeActive, 'sentinel-startup-notice');
  assert.equal(showOverlayCalls.length, 1);
  // Every retry attempt now re-arms the degrade timer fresh.
  assert.equal(JSON.stringify(showOverlayCalls[0].opts), JSON.stringify({ resuming: true, rearmDegradeTimer: true }));
  // The narration now also carries an `at` stamp used to
  // self-heal a stranded narration; assert the other fields and that `at` looks like Date.now().
  const narration = s._restoreRetryNarration;
  assert.equal(narration.attempt, 2);
  assert.equal(narration.maxAttempts, 5);
  assert.equal(narration.code, 'launch_timeout');
  assert.ok(Number.isFinite(narration.at) && narration.at > 0);
  const label = container.querySelector('.snapshot-loading-text');
  assert.equal(label.textContent, 'Preparing session… retry 2 of 5');
});

test('idempotent -- calling _showLoadingOverlay again does not remount', () => {
  const { ctx, state } = buildFailedHandlerContext();
  const container = makeEl('div');
  const s = { _id: 's1a', container, term: {} };
  state.sessions.set('s1a', s);
  ctx.handle({ id: 's1a', retryable: true, attempt: 0, maxAttempts: 0 });
  const label = container.querySelector('.snapshot-loading-text');
  assert.equal(label.textContent, 'Preparing session…', 'attempt/maxAttempts of 0 falls back to the generic label');
});

test('retryable:false + unmapped code keeps the existing red banner and sets the retractable flag', () => {
  const { ctx, state, dismissCalls, writeCalls, resumeBlockedCalls } = buildFailedHandlerContext();
  const container = makeEl('div');
  const s = { _id: 's2', container, term: {} };
  state.sessions.set('s2', s);

  ctx.handle({ id: 's2', retryable: false, code: 'some_unmapped_code', message: 'boom' });

  assert.equal(resumeBlockedCalls.length, 0);
  assert.equal(dismissCalls.length, 1);
  assert.equal(writeCalls.length, 1);
  assert.match(writeCalls[0].data, /Terminal restore failed\./);
  assert.match(writeCalls[0].data, /boom/);
  assert.equal(s.needsAttach, true);
  assert.equal(s._restoreFailureBannerActive, true, 'the banner must be marked retractable');
});

test('retryable:false + an exhausted-set code routes to onSessionResumeBlocked as restore_retries_exhausted', () => {
  const { ctx, state, dismissCalls, writeCalls, resumeBlockedCalls } = buildFailedHandlerContext();
  const container = makeEl('div');
  const s = { _id: 's3', container, term: {} };
  state.sessions.set('s3', s);

  for (const code of ['launch_preflight_unavailable', 'prepare_deferred', 'restore_prepare_failed', 'session_setup_incomplete', 'session_setup_failed']) {
    resumeBlockedCalls.length = 0;
    ctx.handle({ id: 's3', retryable: false, code, message: 'nope' });
    assert.equal(resumeBlockedCalls.length, 1, `code ${code} must route to onSessionResumeBlocked`);
    const blocked = resumeBlockedCalls[0];
    assert.equal(blocked.id, 's3');
    assert.equal(blocked.type, 'resume-blocked');
    assert.equal(blocked.code, 'restore_retries_exhausted');
    assert.equal(blocked.deterministic, false, 'non-deterministic so Retry now re-attaches');
  }
  assert.equal(dismissCalls.length, 0, 'onSessionRestoreFailed itself must not touch the cover on this path');
  assert.equal(writeCalls.length, 0, 'onSessionRestoreFailed itself must not paint the banner on this path');
});

test('restore_retries_exhausted has resume-blocked copy with a Retry-friendly, non-alarming tone', () => {
  // The table lives in public/js/terminal/runtime-22.js (inlined into the composed source).
  assert.match(html, /restore_retries_exhausted:\s*\{\s*tone:\s*'warn',/);
  assert.match(html, /CTM could not prepare this session after several tries\./);
  assert.match(html, /The launch planner kept timing out\. Retry now, or start fresh here\./);
});

// -------------------------------------------------------------------------------------------
// (end-to-end): the resume-blocked card actually renders the new copy and "Retry now"
// re-attaches (sends resume-retry) for this non-deterministic code, the same as any other
// resume-blocked code -- the card never keys retry behavior off `deterministic`.
// -------------------------------------------------------------------------------------------
test('the resume-blocked card renders restore_retries_exhausted copy and Retry now sends resume-retry', () => {
  const copyStart = html.indexOf('const RESUME_BLOCKED_COPY =');
  const copyEnd = html.indexOf('\n};', copyStart) + 3;
  assert.ok(copyStart >= 0 && copyEnd > copyStart);
  const sent = [];
  const ctx = {
    window: {},
    document: { createElement: makeEl },
    clearTimeout() {},
    _clientAgentTypeForSession: () => 'claude',
    _clientAgentCaps: () => ({ label: 'Claude' }),
    _projectSessionLifecycle(s) {
      if (s.container.querySelector('.snapshot-loading-overlay')) return;
      const shell = makeEl('div');
      shell.className = 'snapshot-loading-overlay';
      s.container.appendChild(shell);
    },
    _clearSessionLifecycle() {},
    _showLoadingOverlay() {},
    _ensureResumeLoadingOverlay() {},
    _startFreshSessionForResumeLoading() {},
    setSessionView() {},
    send: (msg) => sent.push(msg),
  };
  vm.runInNewContext(
    html.slice(copyStart, copyEnd)
      + [
        '_resumeClientSessionId', '_resumeBlockedAgentLabel', '_clearRestoreRetryNarration',
        '_enterResumingFromBlocked', '_retryBlockedResume', '_openBlockedResumeConversation',
        // The 'removed'-variant copy resolver consumed by _renderResumeBlockedOverlay.
        '_formatResumeBlockedBytes', '_resumeBlockedCopyForMsg', '_resumeStoreCompleteText', '_resumeBlockedIsMissingTranscript', '_resumeBlockedStoredLine',
        '_resumeCheckedRungWord', '_resumeCheckedLine', '_resumeBlockedBodyWithStore', '_resumeBlockedNote', '_resumeBlockedFromStore', '_resumeBlockedRestore',
        '_resumeBlockedButton', '_resumeBlockedActionsFor', '_appendResumeBlockedActions', '_resumeRetryMessage',
        '_clearResumeCheckPending', '_checkBlockedResumeAgain', '_renderResumeBlockedOverlay',
        '_resumeBlockedSessionLabel', '_resumeBlockedSessionCwd', '_resumeBlockedFolder', '_resumeBlockedIdentity', '_resumeBlockedWhy', '_resumeBlockedDetailLines', '_renderResumeBlockedDetails', '_resumeBlockedLinkButton',
      ].map((name) => extractFunctionSource(html, name, { kind: 'function' }).text).join('\n')
      + '\nthis.render=_renderResumeBlockedOverlay;',
    ctx,
  );
  const container = makeEl('div');
  const session = { _id: 'exhausted-1', container, term: { cols: 100, rows: 30 } };
  assert.equal(ctx.render(session, { code: 'restore_retries_exhausted', deterministic: false }), true);
  const overlay = container.querySelector('.snapshot-loading-overlay');
  assert.match(overlay.querySelector('.snapshot-loading-text').textContent, /could not prepare this session after several tries/);
  const actions = overlay.querySelector('.snapshot-loading-actions');
  assert.deepEqual(actions.children.map((b) => b.textContent), ['Retry now', 'Start fresh here', 'Open Conversation']);
  actions.children[0].onclick();
  const frames = sent.filter((m) => m.type !== 'client-diag'); // card/action diagnostics are asserted in resume-preflight-observability
  assert.equal(frames.length, 1);
  assert.equal(frames[0].type, 'resume-retry');
  assert.equal(frames[0].id, 'exhausted-1');
});

// -------------------------------------------------------------------------------------------
// A painted banner is retractable -- the next live output goes through a full reset
// instead of appending under the stale red lines.
// -------------------------------------------------------------------------------------------
test('_consumeRestorePlaceholderForLiveOutput forces a full reset and clears the banner flag', () => {
  const dismissCalls = [];
  const ctx = {
    TERMINAL_FULL_RESET: '\x1bc',
    _dismissLoadingOverlay(s) { dismissCalls.push(s._id); },
  };
  const runtime10 = fs.readFileSync(path.join(root, 'public', 'js', 'terminal', 'runtime-10.js'), 'utf8')
  + fs.readFileSync(path.join(root, 'public', 'js', 'terminal', 'runtime-10-b.js'), 'utf8');
  vm.runInNewContext(
    // The flag-clearing half is now the shared
    // _retractRestorePlaceholderForAuthoritativeFrame (also used by the frame-v2 route, which
    // must NOT inject a reset); the byte path is the caller that adds TERMINAL_FULL_RESET.
    `${extractFunctionSource(runtime10, '_retractRestorePlaceholderForAuthoritativeFrame', { kind: 'function' }).text}\n${extractFunctionSource(runtime10, '_consumeRestorePlaceholderForLiveOutput', { kind: 'function' }).text}\nthis.consume = _consumeRestorePlaceholderForLiveOutput;`,
    ctx,
  );
  const s = { _id: 'reset-1', _restoreFailureBannerActive: true };
  const result = ctx.consume(s, 'live bytes');
  assert.equal(result, '\x1bclive bytes', 'must force TERMINAL_FULL_RESET ahead of the live bytes');
  assert.equal(s._restoreFailureBannerActive, false, 'the banner flag must be cleared after consumption');
  assert.equal(dismissCalls.length, 1);

  // A second call with no flags set is a pure passthrough (no reset, no dismiss).
  dismissCalls.length = 0;
  const s2 = { _id: 'reset-2' };
  assert.equal(ctx.consume(s2, 'plain bytes'), 'plain bytes');
  assert.equal(dismissCalls.length, 0);
});

// -------------------------------------------------------------------------------------------
// The label reverts to "Resuming session..." on the next starting:true / restore-started,
// and the retry narration is cleared so a later degrade-tick or re-show never resurrects it.
// -------------------------------------------------------------------------------------------
test('onSessionRestoreStarted clears retry narration and resets the cover label', () => {
  const showOverlayCalls = [];
  const state = { sessions: new Map() };
  const ctx = {
    state,
    clearTimeout() {},
    _setSessionRestoreUiState() {},
    _clearExhaustedResumeBlock() {},
    _showLoadingOverlay(s, opts) {
      showOverlayCalls.push(opts);
      if (!s.container.querySelector('.snapshot-loading-overlay')) {
        const overlay = makeEl('div');
        overlay.className = 'snapshot-loading-overlay';
        const label = makeEl('span');
        label.className = 'snapshot-loading-text';
        overlay.appendChild(label);
        s.container.appendChild(overlay);
      }
    },
  };
  vm.runInNewContext(
    `${fn('_hasPaintedCachedResumeSnapshot')}\n${fn('_setLoadingOverlayLabel')}\n${fn('_clearRestoreRetryNarration')}\n${fn('onSessionRestoreStarted')}\nthis.handle = onSessionRestoreStarted;`,
    ctx,
  );
  const container = makeEl('div');
  const overlay = makeEl('div');
  overlay.className = 'snapshot-loading-overlay';
  const label = makeEl('span');
  label.className = 'snapshot-loading-text';
  label.textContent = 'Preparing session… retry 2 of 5';
  overlay.appendChild(label);
  container.appendChild(overlay);
  // term omitted (undefined) -- handler returns right after resetting the label, before the
  // state-sync scrollback follow-up machinery this test does not stub.
  const s = { _id: 'started-1', container, _restoreRetryNarration: { attempt: 2, maxAttempts: 5, code: 'x' } };
  state.sessions.set('started-1', s);

  ctx.handle({ id: 'started-1' });

  assert.equal(s._restoreRetryNarration, null);
  assert.equal(showOverlayCalls.length, 1);
  assert.equal(JSON.stringify(showOverlayCalls[0]), JSON.stringify({ resuming: true }));
  assert.equal(container.querySelector('.snapshot-loading-text').textContent, 'Resuming session…');
});

test('a painted authoritative cached snapshot is presentation-safe during resume, unlike interim or unpainted cache', () => {
  const ctx = { _terminalBufferHasMeaningfulContent: () => true };
  vm.runInNewContext(`${fn('_hasPaintedCachedResumeSnapshot')}\nthis.check = _hasPaintedCachedResumeSnapshot;`, ctx);
  const base = { _resumeCachedSnapshotRequested: true, _cachedSnapshot: 'screen', _cachedSnapshotInterim: false, _snapshotRestoreLastAppliedAt: 1, _snapshotRestoreLastAppliedSource: 'deferred-cache', _cachedSnapshotCols: 80, _cachedSnapshotRows: 24, term: { cols: 80, rows: 24 } };
  assert.equal(ctx.check(base), true);
  assert.equal(ctx.check({ ...base, _cachedSnapshotInterim: true }), false);
  assert.equal(ctx.check({ ...base, _snapshotRestoreLastAppliedAt: 0 }), false);
  assert.equal(ctx.check({ ...base, _resumeCachedSnapshotRequested: false }), false);
  assert.equal(ctx.check({ ...base, _cachedSnapshotRows: 25 }), false);
  assert.equal(ctx.check({ ...base, _resumeBlocked: true }), false);
  assert.equal(ctx.check({ ...base, _resumePromptRequestPending: true }), false);
  assert.equal(ctx.check({ ...base, _restorePlaceholderActive: true }), false);
  assert.equal(ctx.check({ ...base, _restoreStartupNoticeActive: true }), false);
  ctx._terminalBufferHasMeaningfulContent = () => false;
  assert.equal(ctx.check(base), false);
});

test('restore-started after cached paint dismisses the cover without changing resume state', () => {
  const calls = [];
  const state = { sessions: new Map() };
  const ctx = {
    state, clearTimeout() {},
    _terminalBufferHasMeaningfulContent: () => true,
    _clearExhaustedResumeBlock() {}, _clearRestoreRetryNarration() {},
    _setSessionRestoreUiState: (_s, active) => calls.push(['resume', active]),
    _dismissLoadingOverlay: (_s, opts) => calls.push(['dismiss', opts.authority]),
    _showLoadingOverlay: () => calls.push(['show']),
    _setLoadingOverlayLabel() {},
  };
  vm.runInNewContext(`${fn('_hasPaintedCachedResumeSnapshot')}\n${fn('onSessionRestoreStarted')}\nthis.handle = onSessionRestoreStarted;`, ctx);
  const s = { _id: 'cached', _cachedSnapshot: 'screen', _cachedSnapshotInterim: false, _snapshotRestoreLastAppliedAt: 1, _snapshotRestoreLastAppliedSource: 'deferred-cache', _cachedSnapshotCols: 80, _cachedSnapshotRows: 24, term: { cols: 80, rows: 24 } };
  state.sessions.set('cached', s);
  ctx.handle({ id: 'cached', cached: true });
  assert.deepEqual(calls, [['resume', true], ['dismiss', 'activation-ready']]);
});

function snapshotDoneCallback(context) {
  const start = html.indexOf('  const snapshotDone = (info) => {');
  const end = html.indexOf('\n  _beginTerminalSnapshotRestore', start);
  assert.ok(start >= 0 && end > start, 'snapshotDone closure must remain extractable');
  vm.runInNewContext(`${fn('_hasPaintedCachedResumeSnapshot')}\n${html.slice(start, end)}\nthis.done = snapshotDone;`, context);
  return context.done;
}

test('actual snapshotDone callback dismisses only after an accepted cached restore, never rollback', () => {
  const calls = [];
  const s = { _resumeCachedSnapshotRequested: true, _cachedSnapshot: 'screen', _cachedSnapshotInterim: false, _cachedSnapshotCols: 80, _cachedSnapshotRows: 24, term: { cols: 80, rows: 24 } };
  const ctx = {
    s, msg: { id: 'cached', data: 'screen', interim: false }, restoreSource: 'deferred-cache',
    finalExitSnapshot: false, snapshotIncludesExitBanner: false, correlatedSecondaryRecovery: false, preSnapshotHealthBaseline: null,
    state: { activeTab: '' }, window: {},
    Date: { now: () => 7 },
    _terminalRestorePhases: () => ({ PAINT_SETTLING: 'paint-settling' }), _setTerminalViewPhase() {},
    _terminalBufferHasMeaningfulContent: () => true,
    _recordSnapshotRestoreApplied(session) { session._snapshotRestoreLastAppliedAt = 7; session._snapshotRestoreLastAppliedSource = 'deferred-cache'; },
    _dismissLoadingOverlay: (_s, opts) => calls.push(opts.authority), _notifyStateSyncRestoreApplied() {},
    _completeSecondarySnapshotRecovery: () => false, _snapshotSatisfiesStateSyncKeyframeRequest: () => false,
    _clearStateSyncKeyframeRequest() {}, _snapshotAuthoritativeMarker: () => null, _settleReconcileSnapshotGuard() {},
    _ensureFinalSnapshotExitBanner() {}, scanPromptLines() {}, _primeLatestAnswerForTerminalView() {}, _finishTerminalSnapshotRestore() {},
    _snapshotPostRestoreRenderHealthRegression: () => null,
    _scheduleTerminalRenderHealthBaseline() {}, _settleSnapshotRecoveryDebt() {},
    _terminalRenderCheckFullyRendered() {}, isSessionVisibleInSplit: () => false,
    _restoreTerminalViewportIntent: () => true, snapshotViewportIntent: {},
    _forceTerminalPaint() {}, _shouldReconcileCodexTransientStatusRows: () => false,
    _maybeRedrawClaudeTuiAfterRestart() {},
  };
  const done = snapshotDoneCallback(ctx);
  done({ skipped: true, fpMatch: true });
  assert.deepEqual(calls, ['activation-ready']);
  calls.length = 0; s._snapshotRestoreLastAppliedAt = 0;
  done({});
  assert.deepEqual(calls, ['activation-ready'], 'a newly accepted delayed paint dismisses the cover too');
  calls.length = 0; s._snapshotRestoreLastAppliedAt = 0;
  ctx._snapshotPostRestoreRenderHealthRegression = () => 'rollback';
  ctx._rememberSkippedSnapshot = () => {}; ctx._restoreTerminalLastGoodRender = () => {};
  done({});
  assert.deepEqual(calls, [], 'rollback returns before restore-applied provenance and cover dismissal');
  s._localSeq = 11;
  ctx._snapshotAuthoritativeMarker = () => 99;
  ctx._notifyStateSyncRestoreApplied = () => calls.push('ack');
  done({ skipped: true, writeStatus: 'content-v2-authority' });
  assert.equal(s._localSeq, 11, 'a refused write cannot advance the snapshot marker');
  assert.equal(s._snapshotRestoreLastAppliedAt, 0);
  assert.deepEqual(calls, [], 'a refused write neither acknowledges nor dismisses the resume cover');
});

test('onSessionRestoreDeferred{starting:true} clears retry narration and resets the cover label', () => {
  const showOverlayCalls = [];
  const state = { sessions: new Map() };
  const ctx = {
    state,
    clearTimeout() {},
    _terminalBufferLooksLikeRestorePlaceholder() { return false; },
    _terminalBufferHasMeaningfulContent() { return false; },
    _applyServerRestoreStartingPhase() {},
    _setSessionRestoreUiState() {},
    _clearExhaustedResumeBlock() {},
    sessionLifecycleView() { return { state: 'idle' }; },
    _clearSessionLifecycle() {},
    _showLoadingOverlay(s, opts) {
      showOverlayCalls.push(opts);
      if (!s.container.querySelector('.snapshot-loading-overlay')) {
        const overlay = makeEl('div');
        overlay.className = 'snapshot-loading-overlay';
        const label = makeEl('span');
        label.className = 'snapshot-loading-text';
        overlay.appendChild(label);
        s.container.appendChild(overlay);
      }
    },
  };
  vm.runInNewContext(
    `${fn('_setLoadingOverlayLabel')}\n${fn('_clearRestoreRetryNarration')}\n${fn('onSessionRestoreDeferred')}\nthis.handle = onSessionRestoreDeferred;`,
    ctx,
  );
  const container = makeEl('div');
  const overlay = makeEl('div');
  overlay.className = 'snapshot-loading-overlay';
  const label = makeEl('span');
  label.className = 'snapshot-loading-text';
  label.textContent = 'Preparing session… retry 1 of 3';
  overlay.appendChild(label);
  container.appendChild(overlay);
  const s = { _id: 'deferred-1', container, _restoreRetryNarration: { attempt: 1, maxAttempts: 3, code: 'x' } };
  state.sessions.set('deferred-1', s);

  ctx.handle({ id: 'deferred-1', starting: true, attempt: 1, maxAttempts: 3, source: 'server-retry' });

  assert.equal(s._restoreRetryNarration, null);
  assert.equal(showOverlayCalls.length, 1);
  assert.equal(JSON.stringify(showOverlayCalls[0]), JSON.stringify({ resuming: true }));
  assert.equal(container.querySelector('.snapshot-loading-text').textContent, 'Resuming session…');
});

// -------------------------------------------------------------------------------------------
// EVERY code a resume-block can carry has renderable copy. A code with no
// RESUME_BLOCKED_COPY entry falls through to the retryable "Preparing session…" cover (or the
// generic red banner) with nothing the user can resolve -- a test failure, not a silent fallback.
// -------------------------------------------------------------------------------------------
// Codes a `markSessionResumeBlocked` call can set that deliberately have no RESUME_BLOCKED_COPY
// entry. Each entry carries the reason it is allowed to stay uncovered; adding one is a deliberate
// act. Both were read at their call sites (see the reasons).
const COPY_EXEMPT_CODES = [
  // server.js:56311, site 'codex-thread-owned'. Fires while restoring a saved Codex thread that is
  // already attached to another CTM session. That same call site records the runtime-lifecycle
  // 'degraded' notice (reason codex_thread_owned_by_other_ctm, retryable:false), which is the
  // surface the user resolves this from -- not the resume-blocked card.
  'codex_thread_owned_by_other_ctm',
  // lib/session-create/codex-native-provider-gate.js:205 (site 'codex-provider-gate') and
  // lib/session-create/response.js:1084 (site 'codex-provider-exit'). Both also send the typed
  // `{ type:'error', code:'codex_provider_missing', message }` whose sentence names the gateway
  // provider the thread was created on (codex-native-provider-gate.js:207), rendered by
  // public/js/coding-session-model-presentation.js:648. Pre-existing; not introduced by this change.
  'codex_provider_missing',
];

test('every code markSessionResumeBlocked can set has RESUME_BLOCKED_COPY copy', () => {
  // The scan reads each file as UTF-8 with fs -- never ripgrep: server.js contains a NUL byte.
  const files = [path.join(root, 'server.js')];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === 'node_modules') continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith('.js')) files.push(full);
    }
  };
  walk(path.join(root, 'lib'));

  // Every string-literal `code: '<x>'` inside a markSessionResumeBlocked(...) call's argument.
  // The argument is balanced from the call's opening paren, so a nested object/ternary inside it
  // cannot truncate the match.
  const codes = new Set();
  const MARKER = 'markSessionResumeBlocked(';
  for (const file of files) {
    const src = fs.readFileSync(file, 'utf8');
    for (let at = src.indexOf(MARKER); at >= 0; at = src.indexOf(MARKER, at + 1)) {
      let depth = 0;
      let end = at + MARKER.length;
      for (; end < src.length; end += 1) {
        if (src[end] === '(') depth += 1;
        else if (src[end] === ')' && --depth === 0) { end += 1; break; }
      }
      for (const match of src.slice(at, end).matchAll(/code:\s*'([^']+)'/g)) codes.add(match[1]);
    }
  }

  // ... plus every code the pure chooser can return, read from its own source.
  const chooserSrc = fs.readFileSync(path.join(root, 'lib', 'resume-blocked-wire.js'), 'utf8');
  const chooserStart = chooserSrc.indexOf('function deferBlockForExit(');
  assert.ok(chooserStart > 0, 'deferBlockForExit is missing -- update the scan if it moved');
  const chooserEnd = chooserSrc.indexOf('\n}\n', chooserStart);
  assert.ok(chooserEnd > chooserStart, 'the deferBlockForExit body was not terminated');
  const chooserCodes = [...chooserSrc.slice(chooserStart, chooserEnd).matchAll(/code:\s*(?:[^,'\n]*\|\|\s*)?'([^']+)'/g)]
    .map((match) => match[1]);
  assert.ok(chooserCodes.includes('session_crash_loop') && chooserCodes.includes('session_crashed'),
    'the chooser scan must find both exit-truth codes -- update the marker if it moved');
  for (const code of chooserCodes) codes.add(code);

  // The keys are read from the COMPOSED dashboard source: the table lives in
  // public/js/terminal/runtime-22.js, which readDashboardClientSource() inlines.
  const copyTable = vm.runInNewContext(`${constStatement('RESUME_BLOCKED_COPY')}\nRESUME_BLOCKED_COPY;`, {});
  assert.ok(copyTable && typeof copyTable === 'object', 'RESUME_BLOCKED_COPY did not evaluate to an object');

  const missing = [...codes]
    .filter((code) => !Object.prototype.hasOwnProperty.call(copyTable, code) && !COPY_EXEMPT_CODES.includes(code))
    .sort();
  assert.deepEqual(missing, [],
    `these codes can be set on a resume block but have no RESUME_BLOCKED_COPY entry: ${missing.join(', ')}`);

  // The two exit-truth codes must be REAL entries, never exempted into silence.
  assert.ok(Object.prototype.hasOwnProperty.call(copyTable, 'session_crash_loop'));
  assert.ok(Object.prototype.hasOwnProperty.call(copyTable, 'session_crashed'));
});

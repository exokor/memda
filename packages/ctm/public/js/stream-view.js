'use strict';
/**
 * stream-view.js — Conversation view component for Session Stream.
 *
 * Provides:
 * 1. Session tooltip/summary via hover on sidebar items
 * 2. Conversation tab toggle alongside raw terminal
 * 3. WS subscription for live structured events
 */

const _conversationLoadingApi = typeof module === 'object' && module.exports
  ? require('./conversation-loading-state')
  : (typeof window !== 'undefined' ? window.CTMConversationLoading : null);
const _conversationPageContractApi = typeof module === 'object' && module.exports
  ? require('./conversation-page-contract')
  : (typeof window !== 'undefined' ? window.CTMConversationPageContract : null);
const _conversationOlderLaneApi = typeof module === 'object' && module.exports
  ? require('./conversation-older-lane')
  : (typeof window !== 'undefined' ? window.CTMConversationOlderLane : null);
const _conversationControllerApi = typeof module === 'object' && module.exports
  ? require('./conversation-timeline-controller')
  : (typeof window !== 'undefined' ? window.CTMConversationTimelineController : null);
const _streamStatusReconcilerApi = typeof module === 'object' && module.exports
  ? require('./stream-status-reconciler')
  : (typeof window !== 'undefined' ? window.CTMStreamStatusReconciler : null);
const _ctmFsPathApi = typeof module === 'object' && module.exports ? require('./core/fs-path.js') : (typeof window !== 'undefined' ? window.CtmFsPath : null); // The one copy of the path rules
const _browserQosApi = typeof module === 'object' && module.exports
  ? require('./browser-qos')
  : (typeof window !== 'undefined' ? window.CTMBrowserQos : null);
const _rootPrivateRuntimeApi = typeof module === 'object' && module.exports
  ? require('./root-private-state-runtime')
  : (typeof window !== 'undefined' ? window.CTMRootPrivateStateRuntime : null);
const _conversationUxApi = typeof module === 'object' && module.exports ? { follow: require('./conversation-follow'), jump: require('./conversation-jump-latest'), pill: require('./conversation-update-pill') } : { follow: typeof window !== 'undefined' ? window.CTMConversationFollow : null, jump: typeof window !== 'undefined' ? window.CTMConversationJumpLatest : null, pill: typeof window !== 'undefined' ? window.CTMConversationUpdatePill : null }; // Follow-bottom, Jump to latest + outline controls, Updating… pill

// --- State ---
const _streamState = {
  subscriptions: new Map(),
  activeView: new Map(),
  // Page-scoped surface intent carried between session activations. Durable
  // defaults remain per-session; an activation must not rewrite the target's
  // saved preference just because the user was viewing another session.
  navigationView: null,
  tooltipEl: null,
  tooltipTimer: null,
  tooltipAnchorEl: null,
  tooltipRefreshTimer: null,
  tooltipRefreshDebounceTimer: null,
  _tooltipActiveSessionId: null,
  _tooltipPendingSessionId: null,
  _tooltipReqId: 0,
  // Per-session priming bookkeeping.
  //   _primed: sessionId → true once _primeConversationView() has rendered
  //     the HTTP-cached history into the container. Gates live stream-event
  //     rendering: events arriving before priming go into _pendingEvents.
  //   _priming: sessionId → in-flight Promise while the HTTP fetch is
  //     running — prevents duplicate primes when stream-init fires twice
  //     (e.g. reconnect).
  //   _primedTarget/_primingTarget: sessionId → conversation DOM node that
  //     owns the completed/in-flight prime. Tab activation can recreate the
  //     node while keeping the same sessionId; stale state must not make the
  //     new empty node skip its HTTP prime.
  //   _primeToken: sessionId → monotonic generation that invalidates older
  //     in-flight primes when the view is reset or recreated.
  //   _pendingEvents: sessionId → [stream-event...] buffered during prime.
  //   _parentUuidSeen: sessionId → Set of parentUuids already rendered,
  //     used to dedup stream-events that overlap with primed history.
  //   _messageFingerprintSeen: sessionId → Set of semantic message keys
  //     rendered from HTTP history or live stream. This reconciles the two
  //     data planes so stream-init cannot replay rows already in the snapshot.
  _primed: new Map(),
  _primedTarget: new Map(),
  _priming: new Map(),
  _primingTarget: new Map(),
  _primeToken: new Map(),
  _pendingEvents: new Map(),
  _parentUuidSeen: new Map(),
  _messageFingerprintSeen: new Map(),
  // Latest fetched page whose render completed after its Conversation view was
  // hidden. The page is model state until visibility resumes; hidden views never
  // mutate DOM and do not need to refetch/repaint the same history on activation.
  _pendingConversationPages: new Map(),
  // Durable row HWM pushed while the document is hidden. Catch-up remains
  // visible-only, but the model keeps enough information to request the exact
  // missing range when visibility returns.
  _pendingConversationCatchUpHwm: new Map(),
  _pendingConversationWindows: new Map(),
  // One controller owns each mounted Conv surface, including its bounded range
  // store, request lanes, observers, status timer, and render projection.
  _conversationControllers: _conversationControllerApi?.createConversationTimelineRegistry
    ? _conversationControllerApi.createConversationTimelineRegistry()
    : null,
  // sessionId -> RenderCoordinator. Reducers update these while a session is
  // hidden; only the active Conversation view is allowed to commit DOM work.
  _renderCoordinators: new Map(),
  // Per-session retry
  // ladder for degraded/pending ("transient") conversation pages. sessionId -> { timer,
  // attempt, streakStartedAt }. One setTimeout per conv surface, cleared on success or view
  // switch (mirrors _blankBeaconTimers).
  _transientRetry: new Map(),
};

function _conversationSurfaceInstanceId(convView) {
  if (!convView) return 1;
  if (!convView._ctmConversationInstanceId) {
    _conversationSurfaceInstanceId.next = Number(_conversationSurfaceInstanceId.next || 0) + 1;
    convView._ctmConversationInstanceId = _conversationSurfaceInstanceId.next;
  }
  return convView._ctmConversationInstanceId;
}

// The NEWER lane's observer watches the sentinel at the BOTTOM of the scroller (the older edge has
// its own lane and observer): prefetch when it comes within the margin, so scrolling down
// from a mid-history window (an outline jump) loads newer turns before the reader hits the end.
function _conversationHistoryPrefetchMargin(surface) {
  const viewportHeight = Math.max(0, Number(
    surface?.clientHeight || surface?.getBoundingClientRect?.().height || 0,
  ));
  const margin = Math.min(2400, Math.max(1200, viewportHeight * 2));
  return `0px 0px ${Math.round(margin)}px 0px`;
}

function _conversationProjectionAnchorForCommit(surface, requestAnchor) {
  if (!surface || !requestAnchor) return requestAnchor || null;
  const requestedScrollTop = Number(requestAnchor.scrollTop);
  // Anchor-range recovery intentionally carries a durable message identity
  // and pixel offset, but no request-time scrollTop: the row is absent until
  // the exact range arrives. Preserve that semantic anchor so the commit can
  // locate the restored row instead of pinning whichever tail row happened to
  // be visible while recovery was in flight.
  if (requestAnchor.messageId && !Number.isFinite(requestedScrollTop)) {
    return requestAnchor;
  }
  const currentScrollTop = Number(surface.scrollTop || 0);
  if (Number.isFinite(requestedScrollTop) && Math.abs(currentScrollTop - requestedScrollTop) <= 4) {
    return requestAnchor;
  }
  // Prefetch begins before the user reaches the edge. If they keep scrolling
  // while the request is in flight, the live viewport—not the request-time
  // position—owns the merge anchor.
  return _captureConversationScrollAnchor(surface);
}

function _conversationController(sessionId, convView) {
  if (!_streamState._conversationControllers) return null;
  const surface = convView || _streamState._primedTarget.get(sessionId) || _streamState._primingTarget.get(sessionId);
  const instanceId = _conversationSurfaceInstanceId(surface);
  return _streamState._conversationControllers.getOrCreate(sessionId, instanceId, {
    render: (window, context) => {
      if (!surface) return;
      if (surface.dataset && window?.anchor?.followTail) surface.dataset.unseenNewCount = '0';
      if (window?.anchor?.followTail && window.hasNewer !== true) _hideConversationNewerChip(surface);
      return _scheduleConversationWindowProjection(sessionId, surface, window, {
        projectionAnchor: _conversationProjectionAnchorForCommit(
          surface,
          context?.requestContext?.projectionAnchor || null,
        ),
        // Only a live row names the turns it changed (it re-projects just those); a page, resume or
        // hydration re-projects the window.
        changedTurnIds: context?.changedTurnIds || null,
      });
    },
    fetchPage: ({ signal, fresh, cursor, direction, around, residentOrdinal, timeoutMs, outline }) => (
      _fetchConversationPage(sessionId, { fresh, signal, cursor, direction, around, residentOrdinal, timeoutMs, outline })
    ),
    // Both history edges belong to their lanes (own observers, rooted in the scroller).
    onUnseenNew: () => {
      if (!surface?.dataset) return;
      surface.dataset.unseenNewCount = String(Number(surface.dataset.unseenNewCount || 0) + 1); surface._ctmJump?.update(); // The count is shown on the Jump button
    },
    // A detached window declined a tail page / live row: the Latest chip says so.
    onNewerAvailable: () => _showConversationNewerChip(sessionId, surface),
    // A hidden surface pauses both lanes' retry ladders.
    onLifecycle: (state) => _setConversationLanesPaused(surface, state !== 'active'),
    onLoadingState: (loading) => {
      const target = _streamState._primedTarget.get(sessionId)
        || _streamState._primingTarget.get(sessionId)
        || surface;
      if (!target) return;
      if (target.dataset) target.dataset.historyState = loading.state;
      // The older-history lane OWNS its own presentation (the chrome's
      // "Older history could not be loaded - Retry" banner). `older-failed`
      // exists in the state machine for the derivation/state-count contract
      // only; rendering it here would mint a SECOND, Retry-less banner.
      if (loading.state === 'older-failed') return;
      if (loading.state === 'backfilling') {
        _setConversationHistoryEdgeState(target, loading);
        _clearConversationHistoryBanner(target);
      } else if (loading.state === 'idle') {
        _setConversationHistoryEdgeState(target, loading);
        _clearConversationHistoryBanner(target);
      } else {
        _setConversationHistoryBanner(
          target,
          loading.severity === 'alert' ? 'error' : loading.state,
          { message: loading.message || '', announce: true },
        );
      }
    },
    onRefreshDebt: () => {
      if (!_conversationSurfaceIsVisible(sessionId, surface)) return;
      _primeConversationViewHandled(sessionId, surface, { force: true, fresh: true });
    },
    onDispose: () => {
      if (!surface) return;
      _disposeConversationHistoryLanes(surface);
    },
  });
}

// The NEWER edge runs through the same lane machinery as the older one; the surface asks it
// again after every applied page, jump and layout settle (observers only report transitions).
function _recheckConversationNewer(sessionId, convView) {
  if (!convView) return;
  _conversationNewerLane(sessionId, convView)?.recheck();
}

// Layout settles AFTER a projection commits (content-visibility:auto cards replace their intrinsic
// size estimate with the real height on the first paint), and the sentinels' observers only report
// transitions. So both edges are asked once more when the next frames have laid the cards out.
function _scheduleConversationEdgeRecheck(sessionId, convView) {
  if (!convView || typeof requestAnimationFrame !== 'function') return;
  requestOwnerFrame(convView, '_ctmEdgeRecheckRaf', function recheckConversationEdges() {
    if (convView.isConnected === false || !_conversationViewIsVisible(sessionId, convView)) return;
    _conversationOlderLane(sessionId, convView)?.recheck();
    _recheckConversationNewer(sessionId, convView);
  }, { frames: 2 });
}

// One lane per conversation surface. The lane owns the four-state machine
// (idle | loading | failed | end), its own sentinel observer, the in-flight
// placeholder and the chrome's "Older history could not be loaded — Retry" banner.
// It talks to the timeline through a narrow adapter so every outcome of the real
// page load is a typed result: applied, end, or failed with a visible Retry.
function _disposeConversationHistoryLanes(surface) {
  for (const key of ['_ctmOlderLane', '_ctmNewerLane']) {
    surface?.[key]?.lane.dispose();
    if (surface) surface[key] = null;
  }
}

function _setConversationLanesPaused(surface, paused) {
  for (const key of ['_ctmOlderLane', '_ctmNewerLane']) surface?.[key]?.lane?.[paused ? 'pause' : 'resume']();
}

function _conversationOlderLane(sessionId, convView) {
  return _conversationHistoryLane(sessionId, convView, 'older');
}

function _conversationNewerLane(sessionId, convView) {
  return _conversationHistoryLane(sessionId, convView, 'newer');
}

function _conversationHistoryLane(sessionId, convView, direction) {
  const surface = convView
    || _streamState._primedTarget.get(sessionId)
    || _streamState._primingTarget.get(sessionId);
  if (!surface || typeof document === 'undefined') return null;
  if (typeof _conversationOlderLaneApi?.createOlderHistoryLane !== 'function') return null;
  const controller = _conversationController(sessionId, surface);
  if (!controller) return null;
  const newer = direction === 'newer';
  const laneKey = newer ? '_ctmNewerLane' : '_ctmOlderLane';
  const instanceId = _conversationSurfaceInstanceId(surface);
  const owned = surface[laneKey];
  if (owned && owned.instanceId === instanceId) return owned.lane;
  if (owned) _disposeConversationHistoryLanes(surface);
  const structure = _ensureConversationWindowStructure(surface);
  const lane = _conversationOlderLaneApi.createOlderHistoryLane({
    sessionId,
    direction,
    controller: {
      hasOlder: () => controller.hasOlder(),
      oldestCursor: () => controller.oldestCursor(),
      hasNewer: () => controller.hasNewer(),
      newestCursor: () => controller.newestCursor(),
      requestPage: (_lane, requestOptions) => (newer ? _loadConversationNewerPage : _loadConversationOlderPage)(
        sessionId, surface, requestOptions?.cursor, requestOptions,
      ),
    },
    chrome: structure.chrome,
    sentinel: newer ? structure.afterSentinel : structure.olderSentinel,
    placeholder: newer ? null : structure.olderPlaceholder,
    root: surface,
    ...(newer ? { rootMargin: _conversationHistoryPrefetchMargin(surface) } : {}),
    onStateChange: state => {
      _presentConversationOlderLaneState(sessionId, surface, state);
      if (!newer && state?.status === 'end') _setConversationHistoryEdgeState(surface, { state: 'idle' });
    },
  });
  surface[laneKey] = { lane, instanceId };
  if (controller.diagnostics().lifecycle === 'suspended') lane.pause();
  return lane;
}

// An older page starting or finishing is NOT a reason to
// reset `catching-up` / `retrying` / `refreshing` / `initial-loading`. The lane
// only ever writes its OWN state: it may raise `older-failed`, and it may clear
// `older-failed` once it recovers. Everything else is somebody else's state.
function _presentConversationOlderLaneState(sessionId, convView, state) {
  const controller = _conversationController(sessionId, convView);
  if (!controller) return;
  const current = String(controller.diagnostics().loadingState || 'idle');
  const failed = state?.status === 'failed';
  if (failed) {
    if (current === 'older-failed') return;
    controller.transitionLoading(_conversationLoadingState({
      hasContent: _conversationViewHasTranscriptContent(convView),
      olderFailed: true,
    }));
    return;
  }
  if (current !== 'older-failed') return;
  const stillFailed = ['_ctmOlderLane', '_ctmNewerLane']
    .some(key => convView?.[key]?.lane?.state === 'failed');
  if (stillFailed) return;
  controller.transitionLoading(_conversationLoadingState({
    hasContent: _conversationViewHasTranscriptContent(convView),
  }));
}

function _conversationTimelineDiagnostics(sessionId) {
  const registry = _streamState._conversationControllers?.diagnostics?.();
  return registry?.controllers?.find(controller => controller.sessionId === sessionId) || null;
}

if (typeof window !== 'undefined') {
  window.CTMConversationDiagnostics = Object.freeze({
    get: _conversationTimelineDiagnostics,
  });
}

// Deliver one v4 page into the timeline store (whole turns) and publish the window.
function _mergeConversationTimelinePage(sessionId, page, convView) {
  const controller = _conversationController(sessionId, convView);
  if (!controller) return { renderWindow: null, controller: null };
  _syncConversationControllerAnchor(controller, convView);
  const result = controller.deliverPage(page, { requestContext: { direction: 'prime' } });
  return { renderWindow: result.renderWindow || null, controller, detached: result.detached === true };
}

function _conversationLoadingState(input) {
  return _conversationLoadingApi?.deriveConversationLoadingState
    ? _conversationLoadingApi.deriveConversationLoadingState(input)
    : { state: 'idle', message: '', blocking: false, action: '' };
}
// Exposed for the existing missing-transcript banner. The source of truth is the
// current per-session surface, not the page-scoped navigation intent.
if (typeof window !== 'undefined') {
  window._ctmTerminalViewPinned = (sessionId) => _streamState.activeView.get(sessionId) === 'terminal';
}

function _reportClientError(scope, error, details) {
  if (typeof window === 'undefined' || !window.ClientErrors) return;
  window.ClientErrors.report(scope, error, details);
}

function _normalizeSessionViewMode(view) {
  if (view === 'conv' || view === 'conversation') return 'conversation';
  return 'terminal';
}

function _surfaceForViewMode(view) {
  return _normalizeSessionViewMode(view) === 'conversation' ? 'conv' : 'cli';
}

function _viewModeForSurface(surface) {
  return surface === 'conv' ? 'conversation' : 'terminal';
}

function _sessionSurfacePreference(sessionId) {
  const session = typeof state !== 'undefined' && state.sessions ? state.sessions.get(sessionId) : null;
  const meta = session?.meta || {};
  return String(meta.surfacePreference || meta.surface_preference
    || session?.surfacePreference || session?.surface_preference || '').trim().toLowerCase();
}

function _resolveSessionView(sessionId, requested) {
  const allowed = _sessionSurfaceIds(sessionId);
  const requestedSurface = _surfaceForViewMode(requested);
  const selected = allowed.includes(requestedSurface) ? requestedSurface : allowed[0] || 'cli';
  return _viewModeForSurface(selected);
}

function getPreferredSessionView(sessionId) {
  const id = sessionId || (typeof state !== 'undefined' ? state.activeTab : '');
  if (!id) return 'terminal';
  return _streamState.activeView.get(id)
    || _resolveSessionView(id, _viewModeForSurface(_sessionSurfacePreference(id) || _defaultSurfaceForBlockedSession(id) || 'cli'));
}

// Page-scoped navigation intent: "I am reading conversations", independent of
// any one session's durable surface preference. It survives a session switch in
// memory and a reload through the `view=` hash param (index.html's
// _writeSessionHash / captureInitialSessionHashIntent).
function getSessionNavigationView() {
  return _streamState.navigationView || '';
}

function setSessionNavigationView(view) {
  _streamState.navigationView = view ? _normalizeSessionViewMode(view) : null;
  return _streamState.navigationView;
}

if (typeof window !== 'undefined') {
  window.getSessionNavigationView = getSessionNavigationView;
  window.setSessionNavigationView = setSessionNavigationView;
}

function setPreferredSessionView(view, sessionId) {
  const id = sessionId || (typeof state !== 'undefined' ? state.activeTab : '');
  if (!id) return _normalizeSessionViewMode(view);
  return setSessionView(id, view);
}

// A blocked 'store'-rung session with no user-set surface preference (server-backed '') opens on Conv.
function _defaultSurfaceForBlockedSession(sessionId) {
  const session = typeof state !== 'undefined' && state.sessions ? state.sessions.get(sessionId) : null;
  return session && session._resumeBlocked === true && session._resumeBlockedRung === 'store'
    && !_sessionSurfacePreference(sessionId) ? 'conv' : '';
}

function applySessionSurfacePreference(sessionId, opts) {
  opts = opts || {};
  const preference = _sessionSurfacePreference(sessionId);
  // The blocked default outranks page navigation intent and never locks the page into Conv.
  const blockedDefault = _defaultSurfaceForBlockedSession(sessionId);
  // The resume lifecycle is not a
  // surface input. It used to resolve to 'terminal' while `_ctmSessionResumeRequiresTerminal(sid)` was
  // true, which overrode the reader's Conv intent on every tab activation and page load during a resume.
  const view = _resolveSessionView(
    sessionId,
    blockedDefault
      ? _viewModeForSurface(blockedDefault)
      : (_streamState.navigationView || _viewModeForSurface(preference || 'cli')),
  );
  if (!blockedDefault && !_streamState.navigationView) {
    _streamState.navigationView = view;
  }
  return setSessionView(sessionId, view, {
    ...opts,
    remember: false,
  });
}

// Backward-compatible name for rendering scenarios and old clients. It does
// not read or write a durable global preference.
const applyPreferredSessionView = applySessionSurfacePreference;

// --- Tooltip: hover summary on session sidebar items ---

function initStreamTooltip() {
  const tooltip = document.createElement('div');
  tooltip.id = 'stream-tooltip';
  tooltip.style.cssText = `
    display: none; position: fixed; z-index: 10000;
    background: var(--stream-tooltip-bg, var(--surface-2, #1a1a2e)); color: var(--fg, #e0e0e0);
    border: 1px solid var(--border, #333); border-radius: 8px;
    width: min(420px, calc(100vw - 24px)); max-height: min(520px, calc(100vh - 16px));
    overflow: hidden; font-size: 12px; line-height: 1.45; pointer-events: auto;
    user-select: text; cursor: text;
    box-shadow: var(--stream-tooltip-shadow, 0 10px 28px rgba(0,0,0,0.42), 0 0 0 1px rgba(255,255,255,0.02) inset);
  `;
  tooltip.tabIndex = -1;
  tooltip.setAttribute('role', 'dialog');
  tooltip.setAttribute('aria-label', 'Session summary');
  document.body.appendChild(tooltip);
  _streamState.tooltipEl = tooltip;
}

function _tooltipText(value) {
  return String(value || '').replace(/\s+/g, ' ').trim();
}

function _tooltipCap(value, limit) {
  const text = _tooltipText(value);
  if (!limit || text.length <= limit) return text;
  return text.slice(0, Math.max(0, limit - 3)).trimEnd() + '...';
}

function _tooltipPathBasename(value) {
  const text = String(value || '').replace(/\/+$/, '');
  if (!text) return '';
  return _ctmFsPathApi?.baseName(text, _ctmFsPathApi?.flavorForPath(text)) ?? text;
}

function _tooltipShortPath(value, limit) {
  let text = _tooltipText(value);
  if (!text) return '';
  text = _ctmFsPathApi?.shortenHome(text, _ctmFsPathApi?.flavorForPath(text)) ?? text;
  const max = limit || 72;
  if (text.length <= max) return text;
  const head = Math.max(14, Math.floor(max * 0.38));
  const tail = Math.max(18, max - head - 1);
  return text.slice(0, head) + '...' + text.slice(-tail);
}

function _tooltipProjectInfo(session, summary) {
  const meta = session?.meta || {};
  const cwd = _tooltipText(meta.cwd || session?.cwd || summary?.cwd || '');
  const projectPath = _tooltipText(meta.projectPath || meta.project_path || session?.projectPath || session?.project || summary?.projectPath || summary?.project || '');
  const pathText = cwd || projectPath;
  if (!pathText) return null;

  const worktreeMatch = pathText.match(/^(.*)\/\.(?:claude|memda)\/worktrees\/([^/]+)(?:\/(.*))?$/);
  if (worktreeMatch) {
    const repoRoot = worktreeMatch[1] || projectPath || '';
    const repoName = _tooltipPathBasename(repoRoot) || _tooltipPathBasename(projectPath) || 'project';
    const worktreeName = worktreeMatch[2] || _tooltipPathBasename(pathText);
    const innerFolder = _tooltipText(worktreeMatch[3] || '');
    const name = repoName && worktreeName ? `${repoName} / ${worktreeName}` : (worktreeName || repoName);
    return {
      name: innerFolder ? `${name} / ${innerFolder}` : name,
      path: pathText,
      shortPath: _tooltipShortPath(pathText, 78),
      kind: 'worktree',
    };
  }

  const name = _tooltipPathBasename(projectPath || pathText) || pathText;
  return {
    name,
    path: pathText,
    shortPath: _tooltipShortPath(pathText, 78),
    kind: projectPath && cwd && projectPath !== cwd ? 'subfolder' : 'project',
  };
}

function _tooltipAge(value) {
  const ts = typeof value === 'number' ? value : Date.parse(value || '');
  if (!Number.isFinite(ts) || ts <= 0) return '';
  const diff = Math.max(0, Date.now() - ts);
  const sec = Math.floor(diff / 1000);
  if (sec < 45) return 'now';
  const min = Math.floor(sec / 60);
  if (min < 60) return min + 'm ago';
  const hrs = Math.floor(min / 60);
  if (hrs < 24) return hrs + 'h ago';
  return Math.floor(hrs / 24) + 'd ago';
}

function _tooltipStatusLabel(status) {
  const text = _tooltipText(status || 'unknown').toLowerCase();
  return text ? text.charAt(0).toUpperCase() + text.slice(1) : 'Unknown';
}

function _tooltipSourceLabel(source) {
  const key = _tooltipText(source).toLowerCase();
  if (key === 'ai-summary') return 'AI summary';
  if (key === 'latest-prompt') return 'Latest prompt';
  if (key === 'prompt-fallback') return 'Prompt fallback';
  if (key === 'title-fallback') return 'Title fallback';
  if (key === 'missing') return 'Intent missing';
  return key ? _tooltipStatusLabel(key) : 'Fallback';
}

function _tooltipPhaseLabel(phase) {
  const key = _tooltipText(phase).toLowerCase();
  if (key === 'implementing') return 'Implementing';
  if (key === 'investigating') return 'Investigating';
  if (key === 'verifying') return 'Verifying';
  if (key === 'waiting') return 'Needs You';
  if (key === 'running') return 'Running';
  return key ? _tooltipStatusLabel(key) : 'Progress';
}

function _tooltipFreshnessLabel(freshness) {
  const key = _tooltipText(freshness).toLowerCase();
  if (key === 'fresh') return 'Fresh';
  if (key === 'updating') return 'Updating';
  if (key === 'stale') return 'Stale AI';
  if (key === 'fallback') return 'No AI';
  if (key === 'rejected') return 'Rejected AI';
  if (key === 'missing') return 'Missing';
  return key ? _tooltipStatusLabel(key) : 'Freshness';
}

function _tooltipFreshnessTone(freshness) {
  const key = _tooltipText(freshness).toLowerCase();
  if (key === 'fresh') return 'intent';
  if (key === 'updating') return 'progress';
  if (key === 'stale' || key === 'rejected') return 'fallback';
  return 'idle';
}

function _tooltipAgentLabel(session, anchorEl) {
  const agent = _tooltipText(anchorEl?.dataset?.agent).toLowerCase();
  if (agent) {
    return { memda: 'Memda', codex: 'Codex', gemini: 'Gemini', claude: 'Claude Code', shell: 'Shell' }[agent] || _tooltipStatusLabel(agent);
  }
  const cmd = _tooltipText(session?.meta?.cmd).toLowerCase();
  // One command-word decision for every agent label.
  const detected = window.CtmAgentCommand.detectAgentType(cmd);
  const label = { claude: 'Claude Code', codex: 'Codex', gemini: 'Gemini', opencode: 'OpenCode', cursor: 'Cursor', dsh: 'DeepSeek Harness' }[detected];
  if (label) return label;
  if (session?.meta?.type === 'memda') return 'Memda';
  return 'Session';
}

function _tooltipPill(text, tone) {
  const el = document.createElement('span');
  const colors = {
    running: ['rgba(76,175,80,0.18)', '#8fdc93', 'rgba(76,175,80,0.38)'],
    waiting: ['rgba(255,171,64,0.16)', '#ffc46b', 'rgba(255,171,64,0.36)'],
    idle: ['rgba(125,134,170,0.16)', '#9aa4c7', 'rgba(125,134,170,0.26)'],
    intent: ['rgba(122,162,247,0.17)', '#9bbcff', 'rgba(122,162,247,0.34)'],
    fallback: ['rgba(255,171,64,0.14)', '#ffd08a', 'rgba(255,171,64,0.32)'],
    progress: ['rgba(115,218,202,0.14)', '#8ee6d6', 'rgba(115,218,202,0.3)'],
  };
  const safeTone = Object.prototype.hasOwnProperty.call(colors, tone) ? tone : 'idle';
  const c = colors[safeTone];
  el.className = 'stream-tooltip-pill stream-tooltip-pill-' + safeTone;
  el.style.cssText = `
    display:inline-flex;align-items:center;min-height:18px;padding:1px 7px;
    border-radius:5px;background:var(--stream-tooltip-pill-${safeTone}-bg, ${c[0]});
    border:1px solid var(--stream-tooltip-pill-${safeTone}-border, ${c[2]});
    color:var(--stream-tooltip-pill-${safeTone}-fg, ${c[1]});
    font-size:10px;font-weight:650;letter-spacing:0;text-transform:uppercase;
    white-space:nowrap;
  `;
  el.textContent = text;
  return el;
}

function _tooltipSection(label, child) {
  const wrap = document.createElement('div');
  wrap.style.cssText = 'padding:9px 12px 0;';

  const title = document.createElement('div');
  title.style.cssText = 'margin-bottom:4px;color:var(--fg-dim,#727aa1);font-size:10px;font-weight:700;letter-spacing:0;text-transform:uppercase;';
  title.textContent = label;
  wrap.appendChild(title);

  wrap.appendChild(child);
  return wrap;
}

function _tooltipTextBlock(text, muted) {
  const el = document.createElement('div');
  el.style.cssText = `
    color:${muted ? 'var(--fg-dim,#727aa1)' : 'var(--fg,#e0e0e0)'};
    font-size:12.5px;line-height:1.45;overflow:hidden;
    display:-webkit-box;-webkit-line-clamp:4;-webkit-box-orient:vertical;
    overflow-wrap:anywhere;
  `;
  el.textContent = text;
  return el;
}

function _tooltipProjectCard(project) {
  if (!project || !project.path) return null;
  const wrap = document.createElement('div');
  wrap.className = 'stream-tooltip-project';
  wrap.dataset.tooltipProject = project.kind || 'project';
  wrap.title = project.path;
  wrap.style.cssText = `
    margin:8px 12px 0;padding:7px 9px;border-radius:7px;
    border:1px solid var(--stream-tooltip-divider, rgba(125,134,170,0.18));
    background:rgba(122,162,247,0.055);
    background:color-mix(in srgb, var(--accent, #7aa2f7) 7%, transparent);
    display:flex;align-items:center;gap:8px;min-width:0;
  `;

  const marker = document.createElement('span');
  marker.setAttribute('aria-hidden', 'true');
  marker.style.cssText = `
    position:relative;flex:0 0 auto;width:16px;height:12px;margin-top:1px;
    border:1px solid color-mix(in srgb, var(--accent, #7aa2f7) 62%, transparent);
    border-radius:3px;background:color-mix(in srgb, var(--accent, #7aa2f7) 14%, transparent);
    box-shadow:inset 0 1px 0 rgba(255,255,255,0.08);
  `;
  const tab = document.createElement('span');
  tab.style.cssText = `
    position:absolute;left:2px;top:-4px;width:7px;height:4px;border-radius:3px 3px 0 0;
    background:color-mix(in srgb, var(--accent, #7aa2f7) 30%, var(--stream-tooltip-bg, #1a1a2e));
    border:1px solid color-mix(in srgb, var(--accent, #7aa2f7) 55%, transparent);
    border-bottom:0;
  `;
  marker.appendChild(tab);

  const text = document.createElement('div');
  text.style.cssText = 'min-width:0;flex:1 1 auto;';

  const name = document.createElement('div');
  name.style.cssText = 'display:flex;align-items:center;gap:6px;min-width:0;color:var(--fg,#e0e0e0);font-size:11.5px;font-weight:700;line-height:1.25;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;';
  const label = document.createElement('span');
  label.style.cssText = 'flex:0 0 auto;color:var(--fg-dim,#727aa1);font-size:9px;font-weight:800;letter-spacing:0;text-transform:uppercase;';
  label.textContent = 'Project';
  const projectName = document.createElement('span');
  projectName.style.cssText = 'min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;';
  projectName.textContent = project.name || _tooltipPathBasename(project.path) || project.path;
  name.appendChild(label);
  name.appendChild(projectName);

  const path = document.createElement('div');
  path.style.cssText = 'margin-top:2px;color:var(--fg-dim,#727aa1);font-family:var(--mono-font, SFMono-Regular, Menlo, Consolas, monospace);font-size:10.5px;line-height:1.25;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;';
  path.textContent = project.shortPath || project.path;

  text.appendChild(name);
  text.appendChild(path);
  wrap.appendChild(marker);
  wrap.appendChild(text);
  return wrap;
}

function _tooltipAppendProgress(container, progress) {
  const bullets = Array.isArray(progress?.bullets) ? progress.bullets.filter(Boolean).slice(0, 3) : [];
  const body = document.createElement('div');

  if (bullets.length === 0) {
    body.appendChild(_tooltipTextBlock('No progress signal yet.', true));
    container.appendChild(_tooltipSection('Progress', body));
    return;
  }

  const phaseRow = document.createElement('div');
  phaseRow.style.cssText = 'display:flex;gap:6px;align-items:center;margin-bottom:5px;';
  phaseRow.appendChild(_tooltipPill(_tooltipPhaseLabel(progress?.phase), 'progress'));
  const age = _tooltipAge(progress?.updatedAt);
  if (age) {
    const ageEl = document.createElement('span');
    ageEl.style.cssText = 'color:var(--fg-dim,#727aa1);font-size:11px;';
    ageEl.textContent = age;
    phaseRow.appendChild(ageEl);
  }
  body.appendChild(phaseRow);

  for (const bullet of bullets) {
    const row = document.createElement('div');
    row.style.cssText = 'display:flex;gap:7px;margin-top:4px;color:var(--fg,#e0e0e0);';
    const mark = document.createElement('span');
    mark.style.cssText = 'width:5px;height:5px;margin-top:7px;border-radius:50%;background:var(--accent,#7aa2f7);opacity:.8;flex:0 0 auto;';
    const text = document.createElement('span');
    text.style.cssText = 'font-size:12px;line-height:1.4;overflow:hidden;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow-wrap:anywhere;';
    text.textContent = _tooltipCap(bullet, 180);
    row.appendChild(mark);
    row.appendChild(text);
    body.appendChild(row);
  }

  container.appendChild(_tooltipSection('Progress', body));
}
const _ownerOriginPromptText = (text) => (typeof isOwnerPrompt === 'function' && !isOwnerPrompt({ role: 'user', text: text || '' }) ? '' : text); // Never surface a text the owner-prompt predicate rates `session` — the caller falls back to its next field
function _tooltipCurrentTask(summary, session) {
  const currentTask = summary?.currentTask ? { ...summary.currentTask, text: _ownerOriginPromptText(summary.currentTask.text) } : null;
  if (currentTask && (currentTask.text || currentTask.source)) return currentTask;
  const intent = summary?.intent || {};
  const displayText = _tooltipText(intent.text || summary?.summary || _ownerOriginPromptText(summary?.displayPrompt) || _ownerOriginPromptText(summary?.lastPrompt) || session?.meta?.label);
  return {
    text: displayText || null,
    source: intent.source || (summary?.summary ? 'ai-summary' : 'prompt-fallback'),
    confidence: intent.confidence || (summary?.summary ? 'high' : 'low'),
    freshness: intent.freshness || (summary?.summary ? 'fresh' : 'fallback'),
    timestamp: intent.timestamp || 0,
    updatedAt: intent.updatedAt || 0,
    prompt: intent.prompt || _ownerOriginPromptText(summary?.displayPrompt) || _ownerOriginPromptText(summary?.lastPrompt) || null,
    fullPrompt: intent.fullPrompt || _ownerOriginPromptText(summary?.displayPrompt) || _ownerOriginPromptText(summary?.lastPrompt) || null,
  };
}

// The pill is the SAME session row the sidebar and tabs render; the /summary fetch supplies
// turns/branch/title only.
function _tooltipStatusPill(session) {
  const rowStatus = session && typeof getSessionStatus === 'function' ? getSessionStatus(session) : null;
  const statusTone = rowStatus && rowStatus.cls === 'running' ? 'running'
    : rowStatus && rowStatus.cls === 'waiting' ? 'waiting'
    : 'idle';
  const statusPill = _tooltipPill(rowStatus ? rowStatus.text : 'Unknown', statusTone);
  statusPill.dataset.tooltipStatus = '1';
  if (rowStatus && rowStatus.reason) statusPill.title = 'Verdict: ' + rowStatus.reason;
  return statusPill;
}

// The footer age is the same clock as the sidebar/tab badge (age of lastAgentOutputAt).
function _tooltipFooterBits(session) {
  const bits = [];
  const agentOutputAt = Number(session?._statusRow?.lastAgentOutputAt || 0)
    || (typeof SessionActivityUtils !== 'undefined' ? SessionActivityUtils.parseTimeMs(session?.meta?.lastAgentOutputAt) : 0);
  if (agentOutputAt && typeof SessionActivityUtils !== 'undefined') {
    bits.push('Last agent output: ' + SessionActivityUtils.formatRecency(agentOutputAt));
  }
  return bits.concat(_streamState._tooltipFooterTail || []);
}

// An OPEN hover card follows the row. Called from every status-tag refresh (each server frame and
// the 3 s sweep); patches the pill and the age in place, no fetch, no rebuild.
function _syncStreamTooltipStatus() {
  const tooltip = _streamState.tooltipEl;
  const id = _streamState._tooltipActiveSessionId;
  if (!tooltip || !id || !_streamTooltipVisible() || tooltip.dataset.sessionId !== id) return;
  const session = (typeof state !== 'undefined' && state?.sessions?.get) ? state.sessions.get(id) : null;
  if (!session) return;
  const pill = tooltip.querySelector('[data-tooltip-status]');
  if (pill) {
    const fresh = _tooltipStatusPill(session);
    if (pill.textContent !== fresh.textContent || pill.className !== fresh.className || pill.title !== fresh.title) pill.replaceWith(fresh);
  }
  if (typeof BackgroundWork !== 'undefined') BackgroundWork.syncTooltip(tooltip, session._statusRow?.backgroundWork, { cap: _tooltipCap, age: _tooltipAge, sessionId: session.id }, (body) => _tooltipSection('Background work', body));
  const footer = tooltip.querySelector('[data-tooltip-footer]');
  if (footer) {
    const text = _tooltipFooterBits(session).join(' | ');
    if (footer.textContent !== text) footer.textContent = text;
  }
}

function _tooltipAppendAiSummary(container, aiSummary, currentTask) {
  const aiText = _tooltipText(aiSummary?.text);
  if (!aiText) return;
  if (_tooltipText(currentTask?.source) === 'ai-summary' && aiText === _tooltipText(currentTask?.text)) return;

  const body = document.createElement('div');
  const row = document.createElement('div');
  row.style.cssText = 'display:flex;flex-wrap:wrap;gap:6px;margin-bottom:5px;';
  row.appendChild(_tooltipPill(_tooltipFreshnessLabel(aiSummary.status || aiSummary.freshness), _tooltipFreshnessTone(aiSummary.status || aiSummary.freshness)));
  if (aiSummary.model) row.appendChild(_tooltipPill(_tooltipCap(aiSummary.model, 24), 'idle'));
  const age = _tooltipAge(aiSummary.updatedAt);
  if (age) {
    const ageEl = document.createElement('span');
    ageEl.style.cssText = 'align-self:center;color:var(--fg-dim,#727aa1);font-size:11px;';
    ageEl.textContent = age;
    row.appendChild(ageEl);
  }
  body.appendChild(row);
  body.appendChild(_tooltipTextBlock(aiText, false));
  container.appendChild(_tooltipSection('AI Summary', body));
}

function _resolveStreamTooltipAnchor(sessionId) {
  const current = _streamState.tooltipAnchorEl;
  if (current && typeof current.getBoundingClientRect === 'function' && (current.isConnected !== false)) return current;
  if (typeof document === 'undefined' || !document.querySelector) return current;
  try {
    return document.querySelector(`#session-list .session-item[data-session-id="${CSS.escape(sessionId)}"]`) || current;
  } catch {
    return current;
  }
}

function _clearTooltipRefreshTimers() {
  if (_streamState.tooltipRefreshTimer) {
    clearTimeout(_streamState.tooltipRefreshTimer);
    _streamState.tooltipRefreshTimer = null;
  }
  if (_streamState.tooltipRefreshDebounceTimer) {
    clearTimeout(_streamState.tooltipRefreshDebounceTimer);
    _streamState.tooltipRefreshDebounceTimer = null;
  }
}

function _scheduleVisibleStreamTooltipRefresh() {
  if (_streamState.tooltipRefreshTimer) clearTimeout(_streamState.tooltipRefreshTimer);
  _streamState.tooltipRefreshTimer = null;
  if (!_streamTooltipVisible() || !_streamState._tooltipActiveSessionId) return;
  _streamState.tooltipRefreshTimer = setTimeout(() => {
    _streamState.tooltipRefreshTimer = null;
    if (!_streamTooltipVisible() || !_streamState._tooltipActiveSessionId) return;
    const id = _streamState._tooltipActiveSessionId;
    showStreamTooltip(id, _resolveStreamTooltipAnchor(id), { refresh: true });
  }, 10000);
  if (typeof _streamState.tooltipRefreshTimer.unref === 'function') _streamState.tooltipRefreshTimer.unref();
}

function _refreshVisibleStreamTooltip(delayMs = 250) {
  if (!_streamTooltipVisible() || !_streamState._tooltipActiveSessionId) return;
  if (_streamState.tooltipRefreshDebounceTimer) clearTimeout(_streamState.tooltipRefreshDebounceTimer);
  _streamState.tooltipRefreshDebounceTimer = setTimeout(() => {
    _streamState.tooltipRefreshDebounceTimer = null;
    if (!_streamTooltipVisible() || !_streamState._tooltipActiveSessionId) return;
    const id = _streamState._tooltipActiveSessionId;
    showStreamTooltip(id, _resolveStreamTooltipAnchor(id), { refresh: true });
  }, delayMs);
}

async function showStreamTooltip(sessionId, anchorEl, opts = {}) {
  _clearPendingStreamTooltip(false);
  const tooltip = _streamState.tooltipEl;
  if (!tooltip) return;
  if (anchorEl) _streamState.tooltipAnchorEl = anchorEl;

  // Tag this request so we can detect staleness after await
  const requestId = ++_streamState._tooltipReqId;

  const session = (typeof state !== 'undefined' && state?.sessions?.get) ? state.sessions.get(sessionId) : null;
  const agentId = session?.meta?.agentSessionId || sessionId;

  try {
    const resp = await fetch(`/api/sessions/${encodeURIComponent(agentId)}/summary?turns=3`);
    // After await: check if a newer request or hide has occurred
    if (_streamState._tooltipReqId !== requestId) return;
    if (!resp.ok) { hideStreamTooltip(); return; }
    const summary = await resp.json();
    if (_streamState._tooltipReqId !== requestId) return;

    // Build tooltip via DOM — no innerHTML with user data
    tooltip.textContent = '';

    const content = document.createElement('div');
    content.style.cssText = 'padding-bottom:11px;';

    const header = document.createElement('div');
    header.style.cssText = 'display:flex;align-items:flex-start;justify-content:space-between;gap:10px;padding:10px 12px 8px;border-bottom:1px solid var(--border,#333);';

    const titleWrap = document.createElement('div');
    titleWrap.style.cssText = 'flex:1;min-width:0;';
    const title = document.createElement('div');
    title.style.cssText = 'color:var(--fg,#e0e0e0);font-size:12px;font-weight:700;line-height:1.25;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;';
    title.textContent = _tooltipCap(session?.meta?.label || sessionId, 70);
    const subtitle = document.createElement('div');
    subtitle.style.cssText = 'margin-top:2px;color:var(--fg-dim,#727aa1);font-size:11px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;';
    subtitle.textContent = _tooltipAgentLabel(session, anchorEl);
    titleWrap.appendChild(title);
    titleWrap.appendChild(subtitle);

    // Status comes from the SAME session row the sidebar and tabs render; the
    // /summary fetch supplies turns/branch/title only.
    header.appendChild(titleWrap);
    header.appendChild(_tooltipStatusPill(session));
    content.appendChild(header);

    const projectCard = _tooltipProjectCard(_tooltipProjectInfo(session, summary));
    if (projectCard) content.appendChild(projectCard);

    const currentTask = _tooltipCurrentTask(summary, session);
    const displayText = _tooltipText(currentTask.text || _ownerOriginPromptText(summary.displayPrompt) || _ownerOriginPromptText(summary.lastPrompt) || session?.meta?.label);
    const intentBody = document.createElement('div');
    const sourceRow = document.createElement('div');
    sourceRow.style.cssText = 'display:flex;flex-wrap:wrap;gap:6px;margin-bottom:5px;';
    sourceRow.appendChild(_tooltipPill(_tooltipSourceLabel(currentTask.source), currentTask.source === 'ai-summary' ? 'intent' : 'fallback'));
    if (currentTask.freshness) sourceRow.appendChild(_tooltipPill(_tooltipFreshnessLabel(currentTask.freshness), _tooltipFreshnessTone(currentTask.freshness)));
    if (currentTask.confidence) sourceRow.appendChild(_tooltipPill(_tooltipStatusLabel(currentTask.confidence), 'idle'));
    const intentAge = _tooltipAge(currentTask.updatedAt || currentTask.timestamp || currentTask.promptTimestamp);
    if (intentAge) {
      const ageEl = document.createElement('span');
      ageEl.style.cssText = 'align-self:center;color:var(--fg-dim,#727aa1);font-size:11px;';
      ageEl.textContent = intentAge;
      sourceRow.appendChild(ageEl);
    }
    intentBody.appendChild(sourceRow);
    intentBody.appendChild(_tooltipTextBlock(displayText || 'No intent captured yet.', !displayText));
    content.appendChild(_tooltipSection('Current Task', intentBody));

    _tooltipAppendAiSummary(content, summary.aiSummary, currentTask);

    _tooltipAppendProgress(content, summary.progress);
    if (typeof BackgroundWork !== 'undefined') BackgroundWork.syncTooltip(content, session?._statusRow?.backgroundWork, { cap: _tooltipCap, age: _tooltipAge, sessionId: session?.id }, (body) => _tooltipSection('Background work', body));

    _streamState._tooltipFooterTail = [];
    if (summary.turnCount) _streamState._tooltipFooterTail.push(String(summary.turnCount) + ' turns');
    if (session?.meta?.branch) _streamState._tooltipFooterTail.push(session.meta.branch);
    const footerBits = _tooltipFooterBits(session);
    if (footerBits.length) {
      const footer = document.createElement('div');
      footer.dataset.tooltipFooter = '1';
      footer.style.cssText = 'margin:10px 12px 0;padding-top:8px;border-top:1px solid var(--stream-tooltip-divider, rgba(125,134,170,0.18));color:var(--fg-dim,#727aa1);font-size:11px;line-height:1.35;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;';
      footer.textContent = footerBits.join(' | ');
      content.appendChild(footer);
    }

    tooltip.appendChild(content);

    tooltip.dataset.sessionId = sessionId;
    _streamState._tooltipActiveSessionId = sessionId;
    _streamState.tooltipAnchorEl = anchorEl || _streamState.tooltipAnchorEl;
    tooltip.style.display = 'block';

    const anchor = anchorEl || _resolveStreamTooltipAnchor(sessionId);
    if (anchor && typeof anchor.getBoundingClientRect === 'function') {
      // Position next to anchor (right of sidebar)
      const rect = anchor.getBoundingClientRect();
      const sidebar = document.getElementById && document.getElementById('sidebar');
      const sidebarRight = sidebar ? sidebar.getBoundingClientRect().right : rect.right;
      tooltip.style.left = (sidebarRight + 8) + 'px';
      tooltip.style.top = Math.max(8, rect.top - 10) + 'px';

      // Keep within viewport
      const tr = tooltip.getBoundingClientRect();
      const viewportWidth = Number.isFinite(window.innerWidth) ? window.innerWidth : 1200;
      const viewportHeight = Number.isFinite(window.innerHeight) ? window.innerHeight : 800;
      if (tr.right > viewportWidth - 8) {
        tooltip.style.left = (rect.left - tr.width - 8) + 'px';
      }
      if (tr.bottom > viewportHeight - 8) {
        tooltip.style.top = (viewportHeight - tr.height - 8) + 'px';
      }
    }
    if (!opts.noRefresh) _scheduleVisibleStreamTooltipRefresh();
  } catch {
    hideStreamTooltip();
  }
}

function hideStreamTooltip() {
  _clearPendingStreamTooltip(false);
  _clearTooltipRefreshTimers();
  _streamState._tooltipReqId++; // Invalidate any in-flight fetch
  _streamState._tooltipActiveSessionId = null;
  _streamState.tooltipAnchorEl = null;
  if (_streamState.tooltipEl) {
    _streamState.tooltipEl.style.display = 'none';
    delete _streamState.tooltipEl.dataset.sessionId;
  }
}

// --- Conversation View ---

function createConversationView(sessionId) {
  const container = document.createElement('div');
  container.className = 'conversation-view';
  container.dataset.sessionId = sessionId;
  container.dataset.turnMode = 'conversation';
  container.id = 'session-view-conversation-' + sessionId;
  container.setAttribute('role', 'tabpanel');
  container.setAttribute('aria-labelledby', 'session-view-tab-conversation-' + sessionId);
  container.style.cssText = `
    display: none; flex-direction: column; height: 100%;
    overflow-y: auto; padding: 12px 16px; background: var(--conversation-bg, var(--surface-1, #111)); color: var(--fg, #e0e0e0);
    font-size: 13px; line-height: 1.6;
  `;
  container.addEventListener('scroll', () => {
    _scheduleConversationPromptJumpUpdate(sessionId, container);
  }, { passive: true });
  _ensureConversationWindowStructure(container);
  return container;
}

function setConversationSurfaceVisible(sessionId, container, visible, opts) {
  opts = opts || {};
  if (!container) return false;
  container.style.display = visible ? 'flex' : 'none';
  const surfaceVisible = !!visible && _conversationViewIsVisible(sessionId, container);
  const coordinator = _getRenderCoordinator(sessionId, container);
  coordinator?.setVisible(surfaceVisible);
  if (!surfaceVisible) {
    const hiddenChrome = container._ctmConversationChrome;
    if (hiddenChrome) hiddenChrome.hidden = true;
    if (container._ctmConversationOutline) container._ctmConversationOutline.hidden = true;
    _streamState._conversationControllers?.suspend?.(sessionId, 'surface-hidden');
    _hideConversationPromptJump(container);
    return true;
  }
  const structure = _ensureConversationWindowStructure(container);
  if (structure.chrome) structure.chrome.hidden = false;
  if (container._ctmConversationOutline) container._ctmConversationOutline.hidden = false;
  if (container.dataset?.syncing === '1') _setConversationSyncing(container, true); // recorded while hidden
  const controller = _conversationController(sessionId, container);
  if (controller?.diagnostics().lifecycle === 'created') controller.activate(structure);
  else controller?.resume(structure);
  // A resumed (previously hidden) surface's sentinel can already be intersecting with older
  // history available; the observer will not re-fire, so consume the retained intersection.
  _conversationOlderLane(sessionId, container)?.recheck();
  coordinator?.reindexContainer(structure.turnList || container);
  _refreshCoordinatorRenderedTurns(coordinator, container);
  _applyPendingConversationPage(sessionId, container).catch(() => {});
  if (typeof window !== 'undefined' && window._ws) subscribeToStream(window._ws, sessionId);
  if (opts.prime !== false && !_streamState._pendingConversationPages.has(sessionId)) {
    _primeConversationView(sessionId, container, { force: !!opts.force });
  }
  _scheduleConversationPromptJumpUpdate(sessionId, container);
  return true;
}

function _conversationSurfaceIsVisible(sessionId, convView) {
  return _conversationViewIsVisible(sessionId, convView);
}

if (typeof window !== 'undefined') {
  window.SessionSurfaceViews = {
    createConversationView,
    setConversationVisible: setConversationSurfaceVisible,
  };
}

function _agentSessionRecord(sessionId) {
  if (typeof state === 'undefined' || !state.sessions || typeof state.sessions.get !== 'function') return null;
  return state.sessions.get(sessionId) || null;
}

function _sessionSurfaceIds(sessionId) {
  if (typeof window === 'undefined') return ['cli'];
  const session = _agentSessionRecord(sessionId) || {};
  const caps = typeof window._ctmAgentCapsForSession === 'function'
    ? window._ctmAgentCapsForSession(sessionId)
    : (session.meta?.agentCapabilities || session.meta?.agent_capabilities || {});
  const meta = session.meta || {};
  const rawAgentType = meta.agentType || meta.agent_type || caps?.agentType || 'shell';
  const agentType = typeof _clientNormalizeAgentType === 'function'
    ? (_clientNormalizeAgentType(rawAgentType) || rawAgentType)
    : rawAgentType;
  const explicit = caps && caps.surfaces;
  const ids = explicit
    ? ['cli', 'conv'].filter((surface) => explicit[surface]?.available === true)
    : [
        ...(agentType === 'memda' ? [] : ['cli']),
        ...(caps?.structuredTranscript ? ['conv'] : []),
      ];
  return ids.length ? ids : ['cli'];
}

// _buildCollapsible and renderConversationEvent live in
// public/js/message-renderer.js.
// Wrappers below preserve the existing call-site shape inside this module.
function _buildCollapsible(headerLabel, headerLabelColor, preview, bodyEl) {
  return MR._buildCollapsible(headerLabel, headerLabelColor, preview, bodyEl);
}

function renderConversationEvent(evt) {
  const startedAt = performance.now();
  const el = MR.renderConversationEvent(evt);
  _assignConversationRowId(el, evt); // tag with the server stable id for replace-by-id
  _attachConversationOverflowLoader(el, { ...(evt?.data || {}), stableKey: evt?.id || evt?.data?.id }, evt?.sessionId);
  _recordRenderSpan('render.message_render', startedAt);
  return el;
}

// Patching the DOM is not enough — the resident record has
// to carry the hydrated text too, or the next window projection re-materializes
// the truncated payload as a second copy of the same row.
function _hydrateConversationStoreRecord(sessionId, container, hydratedEvent) {
  const messageId = String(hydratedEvent?.id || hydratedEvent?.data?.ids?.messageId || '');
  if (!messageId || !container) return false;
  const controller = _streamState._conversationControllers?.get(sessionId);
  if (typeof controller?.hydrateRecord !== 'function') return false;
  return controller.hydrateRecord(messageId, String(hydratedEvent?.data?.text ?? ''));
}

// A row the server left as a pointer (`contentOverflow`) carries a "Load full content" button
// (MR.attachOverflowLoader, the ONE implementation Review shares). Here it hydrates that ENTRY in
// the timeline store; the window projection then re-renders the owning turn from the store. The DOM
// is never patched or re-minted here: a turn rebuilt from one record used to lose every
// reply but the hydrated one.
function _conversationOverflowOptions(sessionId) {
  return {
    forRecord: (record, el) => _conversationHydrationActions(
      sessionId || record?.contentOverflow?.sessionId,
    ).overflowOptions.forRecord(record, el),
  };
}

// The async-hydration owner lives in the controller module; this is only the wiring it needs: a
// read-only controller lookup (never allocates), the existing entries adapter, the existing reporter.
function _conversationHydrationActions(sessionId) {
  return _conversationControllerApi.createConversationHydrationActions({
    sessionId,
    getController: () => _streamState._conversationControllers?.get(sessionId) || null,
    fetchEntries: (cursor) => _fetchConversationEntries(sessionId, cursor),
    reportError: (error, turnId) => _reportClientError('conversation-expand-elided', error, { sessionId, turnId }),
  });
}

function _attachConversationOverflowLoader(el, record, sessionId) {
  return MR.attachOverflowLoader(el, record, _conversationOverflowOptions(sessionId));
}

function _linkConversationDocumentReferences(container, root) {
  if (!container || !root || !window.CTMDocLinks || typeof window.CTMDocLinks.linkifyElement !== 'function') return;
  const startedAt = performance.now();
  try {
    const sessionId = container.dataset?.sessionId || '';
    window.CTMDocLinks.linkifyElement(root, window.CTMDocLinks.contextForSession(sessionId));
  } catch (e) {
    console.warn('[stream-view] document linkification failed:', e && e.message ? e.message : e);
  } finally {
    _recordRenderSpan('render.linkify', startedAt);
  }
}

function _assignConversationParentUuid(el, parentUuid) {
  if (!el || !parentUuid) return;
  if (el.classList && (
    el.classList.contains('conv-activity-group') ||
    el.classList.contains('conv-tool-group') ||
    el.classList.contains('conv-warning-group') ||
    el.classList.contains('conv-system-group')
  )) {
    const items = el.querySelector('.thought-group-items');
    const row = items && (items.lastElementChild || (items.children && items.children[items.children.length - 1]));
    if (row && row.dataset && !row.dataset.parentUuid) row.dataset.parentUuid = parentUuid;
  } else if (el.dataset) {
    el.dataset.parentUuid = parentUuid;
  }
}

// Tag a rendered conversation node with the server-stamped stable id
// so a later update REPLACES it BY ID — the provider-agnostic key that works even
// when a primed row carries no data-parent-uuid (the stale-cache path), which
// otherwise makes a live update duplicate. Mirrors _assignConversationParentUuid.
function _assignConversationRowId(el, evt) {
  const id = String(evt?.id ?? evt?.data?.id ?? '').trim();
  const turnId = String(evt?.turnId ?? evt?.data?.turnId ?? id).trim();
  // Stamp
  // data-kind alongside data-message-id/data-turn-id so the Conv view's rows can be
  // located by identity -- e.g. openFinalAnswerInConversation's
  // _newestFinalAnswerRow() selects [data-kind="assistant_final"].
  const kind = typeof evt?.kind === 'string' && evt.kind ? evt.kind : '';
  if (!el || (!id && !turnId && !kind)) return;
  if (el.classList && (
    el.classList.contains('conv-activity-group') ||
    el.classList.contains('conv-tool-group') ||
    el.classList.contains('conv-warning-group') ||
    el.classList.contains('conv-system-group')
  )) {
    const items = el.querySelector('.thought-group-items');
    const row = items && (items.lastElementChild || (items.children && items.children[items.children.length - 1]));
    if (row && row.dataset) {
      if (id && !row.dataset.messageId) row.dataset.messageId = id;
      if (turnId && !row.dataset.turnId) row.dataset.turnId = turnId;
      if (kind && !row.dataset.kind) row.dataset.kind = kind;
    }
  } else if (el.dataset) {
    if (id && !el.dataset.messageId) el.dataset.messageId = id;
    if (turnId && !el.dataset.turnId) el.dataset.turnId = turnId;
    if (kind && !el.dataset.kind) el.dataset.kind = kind;
  }
}

function _conversationRowByMessageId(container, evt) {
  const id = String(evt?.id ?? evt?.data?.id ?? '').trim();
  if (!id || !container || typeof container.querySelector !== 'function' || typeof CSS === 'undefined') return null;
  try { return container.querySelector(`[data-message-id="${CSS.escape(id)}"]`); }
  catch { return null; }
}

// locate the newest currently-rendered assistant_final row by identity
// (data-kind, stamped by _assignConversationRowId), never by scanning
// rendered text. openFinalAnswerInConversation (below) resolves identity from
// server data instead of this DOM scan, so a stale/partial render can never
// be mistaken for the true newest answer; this helper remains a general
// DOM-identity utility (and is unit-tested directly).
function _newestFinalAnswerRow(container) {
  if (!container || typeof container.querySelectorAll !== 'function') return null;
  let rows;
  try { rows = container.querySelectorAll('[data-kind="assistant_final"]'); }
  catch { return null; }
  if (!rows || !rows.length) return null;
  return rows[rows.length - 1];
}
if (typeof window !== 'undefined') window._newestFinalAnswerRow = _newestFinalAnswerRow;

function _conversationAnchorRowByMessageId(container, messageId, targetOffset = 0) {
  const id = String(messageId || '').trim();
  if (!id || !container || typeof container.querySelectorAll !== 'function' || typeof CSS === 'undefined') return null;
  let containerTop = 0;
  try { containerTop = Number(container.getBoundingClientRect?.().top || 0); } catch { containerTop = 0; }
  let candidates;
  try { candidates = container.querySelectorAll(`[data-message-id="${CSS.escape(id)}"]`); }
  catch { return null; }
  let best = null;
  let bestDistance = Number.POSITIVE_INFINITY;
  for (const candidate of candidates || []) {
    if (candidate?.isConnected === false || typeof candidate?.getBoundingClientRect !== 'function') continue;
    let rect;
    try { rect = candidate.getBoundingClientRect(); } catch { continue; }
    if (!(Number(rect?.height || 0) > 0)) continue;
    const distance = Math.abs((Number(rect.top || 0) - containerTop) - Number(targetOffset || 0));
    if (distance < bestDistance) {
      best = candidate;
      bestDistance = distance;
    }
  }
  return best;
}

// The session actions (⋯) menu's "Show final answer" item calls
// this. Resolves the newest assistant_final row's identity from a server
// fetch FIRST -- never from whatever the Conv view happens to have rendered
// -- so a stale/older-page row is never mistaken for the true newest answer,
// and a miss never touches the active view at all (no switch, no
// revert, no terminal-panel side effects -- that panel no longer exists).
// Only once an answer is confirmed to exist does it switch to the
// Conv view (once) and ensure the row is rendered before scrolling to it.
// Returns 'scrolled' | 'loaded-then-scrolled' | 'no-final-answer' |
// 'no-conversation-surface' | 'busy' | 'fetch-failed'.
// The newest final answer in a v4 page: the last turn that has one, identified by the id its answer
// card carries (data-message-id = the first row of the answer run, data-kind="assistant_final").
function _newestFinalAnswerIdentity(turns) {
  for (let i = (turns || []).length - 1; i >= 0; i -= 1) {
    let runStart = null;
    let found = null;
    for (const entry of turns[i]?.entries || []) {
      if (entry.kind !== 'answer') { runStart = null; continue; }
      if (runStart === null) runStart = (entry.stableKeys || [])[0] || null;
      if (entry.final === true && runStart) found = runStart;
    }
    if (found) return { id: found, turnId: turns[i].turnId };
  }
  return null;
}

async function openFinalAnswerInConversation(sessionId) {
  const noConv = () => {
    if (typeof toast === 'function') toast('No conversation view for this session', { type: 'info' });
    return 'no-conversation-surface';
  };
  const noFinal = () => {
    if (typeof toast === 'function') toast('No final answer yet', { type: 'info' });
    return 'no-final-answer';
  };
  const caps = (typeof window !== 'undefined' && typeof window._ctmAgentCapsForSession === 'function')
    ? window._ctmAgentCapsForSession(sessionId)
    : null;
  if (!caps || !caps.surfaces?.conv?.available) return noConv();
  const session = _agentSessionRecord(sessionId);
  if (session && session._finalAnswerOpenInFlight) return 'busy';
  if (session) session._finalAnswerOpenInFlight = true;
  try {
    let page;
    try {
      page = await _fetchConversationPage(sessionId, { fresh: true });
    } catch (err) {
      // a 503/timeout/HTTP error here (CTM_CONVERSATION_HISTORY_DEFERRED and friends,
      // e.g. right after a restart while Conv history is still importing) used to
      // propagate out of both callers as a silent no-op + unhandled rejection. Surface
      // it and return a distinct result instead of letting it fall through to `no-final-answer`.
      if (typeof toast === 'function') toast('Conversation history is still loading', { type: 'info' });
      return 'fetch-failed';
    }
    const target = _newestFinalAnswerIdentity(page?.turns);
    if (!target) return noFinal();
    if (_streamState.activeView.get(sessionId) !== 'conversation') setSessionView(sessionId, 'conversation');
    const container = (typeof document !== 'undefined' && typeof CSS !== 'undefined')
      ? document.querySelector(`.conversation-view[data-session-id="${CSS.escape(sessionId)}"]`)
      : null;
    if (!container) return noConv();
    let row = _conversationRowByMessageId(container, { id: target.id });
    let result = 'scrolled';
    if (!row) {
      await _primeConversationView(sessionId, container, { force: true, fresh: true });
      row = _conversationRowByMessageId(container, { id: target.id });
      result = 'loaded-then-scrolled';
    }
    if (!row) return noFinal(); container._ctmFollow?.release(); // A deliberate move to an answer ends follow-bottom
    const turn = row.closest?.('.prompt-turn');
    if (turn && MR?.setPromptTurnExpanded) MR.setPromptTurnExpanded(turn, true);
    const anchor = _conversationAnchorRowByMessageId(container, row.dataset.messageId, 8) || row;
    const top = Math.max(0, Number(container.scrollTop || 0)
      + anchor.getBoundingClientRect().top - container.getBoundingClientRect().top - 8);
    if (container.scrollTo) container.scrollTo({ top, behavior: 'auto' });
    else container.scrollTop = top;
    return result;
  } finally {
    const refreshed = _agentSessionRecord(sessionId);
    if (refreshed) refreshed._finalAnswerOpenInFlight = false;
  }
}
if (typeof window !== 'undefined') window.openFinalAnswerInConversation = openFinalAnswerInConversation;

function _conversationScrollNearBottom(container) {
  if (!container) return true;
  const remaining = Number(container.scrollHeight || 0)
    - Number(container.scrollTop || 0)
    - Number(container.clientHeight || 0);
  return remaining < 100;
}

const _CONVERSATION_PROMPT_JUMP_PREVIEW_LIMIT = 120;

function _conversationPromptJumpHost(container) {
  if (!container) return null;
  return container.closest?.('.term-container') || container.parentElement || null;
}

function _observeConversationPromptJumpGeometry(container) {
  if (!container || container._promptJumpResizeObserver || typeof ResizeObserver !== 'function') return;
  const sessionId = container.dataset?.sessionId || '';
  const observer = new ResizeObserver(() => {
    if (container.isConnected === false) {
      observer.disconnect();
      container._promptJumpResizeObserver = null;
      return;
    }
    _scheduleConversationPromptJumpUpdate(sessionId, container, 'resize');
  });
  container._promptJumpResizeObserver = observer;
  observer.observe(container);
}

function _conversationPromptJumpLayer(container, create) {
  const host = _conversationPromptJumpHost(container);
  if (!host || typeof host.querySelector !== 'function') return null;
  let layer = host.querySelector(':scope > .conversation-prompt-jump-layer');
  if (create) _observeConversationPromptJumpGeometry(container);
  if (layer || !create || typeof document === 'undefined') return layer;

  layer = document.createElement('div');
  layer.className = 'conversation-prompt-jump-layer';
  layer.setAttribute('aria-hidden', 'true');

  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'conversation-prompt-jump';
  button.title = 'Jump to this response\u2019s prompt';
  button.setAttribute('aria-label', 'Jump to this response\u2019s prompt');

  const icon = document.createElement('span');
  icon.className = 'conversation-prompt-jump-icon';
  icon.setAttribute('aria-hidden', 'true');
  icon.textContent = '\u2191';

  const label = document.createElement('span');
  label.className = 'conversation-prompt-jump-label';
  label.textContent = 'Prompt';

  const preview = document.createElement('span');
  preview.className = 'conversation-prompt-jump-preview';

  button.append(icon, label, preview);
  button.addEventListener('click', (event) => {
    event.preventDefault();
    event.stopPropagation();
    _jumpToConversationPrompt(container, layer._targetTurn);
  });
  layer.appendChild(button);
  host.appendChild(layer);
  return layer;
}

function _hideConversationPromptJump(container, { keepObserver = false } = {}) {
  const layer = _conversationPromptJumpLayer(container, false);
  if (layer) {
    layer.classList.remove('visible');
    layer.setAttribute('aria-hidden', 'true');
    layer._targetTurn = null;
  }
  if (!keepObserver && container?._promptJumpResizeObserver) {
    container._promptJumpResizeObserver.disconnect();
    container._promptJumpResizeObserver = null;
  }
}

function _positionConversationPromptJump(container, layer) {
  const host = _conversationPromptJumpHost(container);
  if (!host || !layer || typeof container.getBoundingClientRect !== 'function'
      || typeof host.getBoundingClientRect !== 'function') return false;
  const hostRect = host.getBoundingClientRect();
  const viewRect = container.getBoundingClientRect();
  if (!hostRect || !viewRect || viewRect.width <= 0 || viewRect.height <= 0) return false;
  layer.style.top = `${Math.max(8, viewRect.top - hostRect.top + 12)}px`;
  layer.style.left = `${Math.max(0, viewRect.left - hostRect.left)}px`;
  layer.style.width = `${Math.max(0, viewRect.width)}px`;
  layer.classList.toggle('compact', viewRect.width < 680);
  return true;
}

function _conversationPromptTurnAtReadingEdge(container) {
  if (!container || _conversationScrollNearBottom(container)
      || typeof container.getBoundingClientRect !== 'function') return null;
  const viewRect = container.getBoundingClientRect();
  if (!viewRect || viewRect.width <= 0 || viewRect.height <= 0) return null;

  let paddingLeft = 0;
  try { paddingLeft = parseFloat(getComputedStyle(container).paddingLeft) || 0; } catch { /* expected: detached DOM nodes may reject style measurement */ }
  const probeX = Math.min(viewRect.right - 8, viewRect.left + paddingLeft + 10);
  const probeYs = [
    viewRect.top + 10,
    viewRect.top + Math.min(42, Math.max(18, viewRect.height * 0.12)),
  ];

  let turn = null;
  for (const probeY of probeYs) {
    let hits = [];
    try {
      if (typeof document.elementsFromPoint === 'function') hits = document.elementsFromPoint(probeX, probeY);
      else if (typeof document.elementFromPoint === 'function') hits = [document.elementFromPoint(probeX, probeY)];
    } catch { /* expected: browser hit-testing APIs may be unavailable during teardown */ }
    for (const hit of hits) {
      const candidate = hit?.closest?.('.prompt-turn');
      if (!candidate || candidate.classList?.contains('setup-turn') || !container.contains(candidate)) continue;
      turn = candidate;
      break;
    }
    if (turn) break;
  }
  if (!turn) return null;

  const header = turn.querySelector?.('.prompt-turn-header');
  if (!header || typeof header.getBoundingClientRect !== 'function'
      || typeof turn.getBoundingClientRect !== 'function') return null;
  const headerRect = header.getBoundingClientRect();
  const turnRect = turn.getBoundingClientRect();
  const readingTop = viewRect.top + 2;
  if (headerRect.bottom >= readingTop) return null;
  if (turnRect.bottom <= readingTop || turnRect.top >= viewRect.bottom - 2) return null;
  return turn;
}

function _conversationPromptJumpPreview(turn) {
  const text = turn?.querySelector?.('.prompt-turn-prompt .msg-text')?.textContent || '';
  const normalized = String(text).replace(/\s+/g, ' ').trim();
  if (normalized.length <= _CONVERSATION_PROMPT_JUMP_PREVIEW_LIMIT) return normalized;
  return `${normalized.slice(0, _CONVERSATION_PROMPT_JUMP_PREVIEW_LIMIT - 1).trimEnd()}\u2026`;
}

function _updateConversationPromptJump(sessionId, container, reason) {
  container._promptJumpRaf = 0;
  if (!_conversationViewIsVisible(sessionId, container)) {
    _hideConversationPromptJump(container);
    return;
  }
  // A width change reflows content-visibility:auto cards; their sizes settle a frame later, so the
  // first post-resize probe is not final. The observer belongs to the view: a resize miss hides the
  // chip but keeps observing, and one unchained 'resize-settle' probe runs next frame (dropped by
  // the rAF dedupe if a scroll update is pending; that update probes again).
  const resizing = reason === 'resize';
  const target = _conversationPromptTurnAtReadingEdge(container);
  if (resizing) _scheduleConversationPromptJumpUpdate(sessionId, container, 'resize-settle');
  if (!target) {
    _hideConversationPromptJump(container, { keepObserver: resizing });
    return;
  }
  const layer = _conversationPromptJumpLayer(container, true);
  if (!layer || !_positionConversationPromptJump(container, layer)) return;
  const preview = _conversationPromptJumpPreview(target);
  const button = layer.querySelector('.conversation-prompt-jump');
  const previewEl = layer.querySelector('.conversation-prompt-jump-preview');
  if (previewEl) previewEl.textContent = preview;
  if (button) {
    const description = preview ? `Jump to prompt: ${preview}` : 'Jump to this response\u2019s prompt';
    button.title = description;
    button.setAttribute('aria-label', description);
  }
  layer._targetTurn = target;
  layer.classList.add('visible');
  layer.setAttribute('aria-hidden', 'false');
}

function _scheduleConversationPromptJumpUpdate(sessionId, container, reason) {
  if (!container || container._promptJumpRaf) return;
  const schedule = typeof requestAnimationFrame === 'function'
    ? requestAnimationFrame
    : (callback) => setTimeout(callback, 0);
  container._promptJumpRaf = schedule(() => _updateConversationPromptJump(sessionId, container, reason));
}

function _jumpToConversationPrompt(container, knownTurn) {
  if (!container) return false;
  const target = knownTurn?.isConnected && container.contains(knownTurn)
    ? knownTurn
    : _conversationPromptTurnAtReadingEdge(container);
  const header = target?.querySelector?.('.prompt-turn-header');
  if (!target || !header) return false;
  if (MR && typeof MR.setPromptTurnExpanded === 'function') {
    MR.setPromptTurnExpanded(target, true);
  }

  const viewRect = container.getBoundingClientRect();
  const headerRect = header.getBoundingClientRect();
  const destination = Math.max(0, Number(container.scrollTop || 0)
    + Number(headerRect.top || 0) - Number(viewRect.top || 0) - 12);
  let reducedMotion = false;
  try {
    reducedMotion = !!window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
  } catch { /* expected: matchMedia capability probe may be unavailable */ }
  if (typeof container.scrollTo === 'function') { container._ctmFollow?.release(); // A jump to a prompt header ends follow-bottom (a smooth scroll crosses resizing cards)
    container.scrollTo({ top: destination, behavior: reducedMotion ? 'auto' : 'smooth' });
  } else {
    container.scrollTop = destination;
  }
  _hideConversationPromptJump(container);
  try { header.focus({ preventScroll: true }); } catch { try { header.focus(); } catch { /* expected: detached prompt headers cannot receive focus */ } }
  _scheduleConversationPromptJumpUpdate(container.dataset?.sessionId || '', container);
  return true;
}

// Block-level conversation nodes whose on-screen position scroll can be pinned to. Used with
// .closest(), so no :scope combinators — we walk up from the hit-tested element to the nearest one.
const _CONVERSATION_ANCHOR_SELECTOR = [
  '.prompt-turn',
  '.review-msg',
  '.thought-group',
  '.conversation-state',
  '.prompt-turn-header',
  '.tool-activity-item',
  '.system-activity-item',
  '.msg-text',
].join(', ');

function _firstConversationScrollAnchor(container) {
  let node = container?.firstElementChild || null;
  while (node && (_isConversationControlNode(node) || node.dataset?.conversationState)) {
    node = node.nextElementSibling;
  }
  return node;
}

// The anchor's DURABLE identity: the stable message id AND the turn key.
// A keyed reconcile replaces the row node, so the captured element alone is not
// enough to re-find the reading position after a projection.
function _stampConversationAnchorIdentity(anchor, el, topOffset) {
  anchor.element = el;
  const messageNode = el?.dataset?.messageId ? el : el?.closest?.('[data-message-id]');
  anchor.messageId = messageNode?.dataset?.messageId || null;
  const turnNode = el?.dataset?.turnKey ? el : el?.closest?.('[data-turn-key]');
  anchor.turnKey = turnNode?.dataset?.turnKey || null;
  anchor.topOffset = Number(topOffset) || 0;
  return anchor;
}

function _captureConversationScrollAnchor(container, knownAnchor) {
  if (!container) return null;
  // Loading/status chrome lives OUTSIDE this scroller now, so it can no
  // longer overflow the viewport before the first transcript row lands. The
  // `loadingOnly` guard existed only to paper over that and is
  // deleted with the spacer it protected.
  const followBottom = _conversationScrollNearBottom(container);
  const anchor = {
    followBottom,
    scrollTop: Number(container.scrollTop || 0),
    scrollHeight: Number(container.scrollHeight || 0),
    element: null,
    messageId: null,
    turnKey: null,
    topOffset: 0,
    applied: false,
  };
  if (followBottom) return anchor;
  let containerRect = null;
  try { containerRect = container.getBoundingClientRect && container.getBoundingClientRect(); } catch { /* expected: detached conversation containers may reject measurement */ }
  if (!containerRect) return anchor;
  const top = Number(containerRect.top || 0);
  const bottom = top + Number(container.clientHeight || containerRect.height || 0);
  const ownsKnownAnchor = !!knownAnchor
    && knownAnchor.isConnected !== false
    && (typeof container.contains !== 'function' || container.contains(knownAnchor));
  let el = ownsKnownAnchor
    ? knownAnchor
    : null;
  if (el && typeof el.getBoundingClientRect === 'function') {
    let rect = null;
    try { rect = el.getBoundingClientRect(); } catch { /* expected: a concurrently removed row cannot be measured */ }
    if (rect
      && Number(rect.height || 0) > 0
      && Number(rect.bottom || 0) > top + 2
      && Number(rect.top || 0) < bottom - 2) {
      _stampConversationAnchorIdentity(anchor, el, Number(rect.top || 0) - top);
      return anchor;
    }
  }
  // Find the element at the top of the visible conversation with ONE O(1) hit-test, not an
  // O(all-nodes) querySelectorAll + per-node getBoundingClientRect scan. That scan ran once per
  // streamed event; on a long conversation scrolled up it walked every node above the viewport,
  // forcing hundreds of ms of layout per event, back-to-back through an agent-stream burst — the
  // live LoAF profile attributed ~10s of the freeze to this file. document.elementFromPoint returns
  // the painted element at the viewport point directly; .closest() lifts it to the nearest anchor
  // block. The restore side only needs a stable visible element + its offset, so any such node works.
  try {
    if (typeof document.elementFromPoint === 'function') {
      // Probe the content column, not the scroller's padded left gutter. The old
      // left+8 point routinely hit the viewport background, yielding no stable
      // message anchor and making an older-page merge fall back to the tail.
      const probeX = Math.min(
        (window.innerWidth || 0) - 1,
        Math.max(0, Number(containerRect.left || 0) + Number(containerRect.width || 0) / 2),
      );
      // The scroller's content origin IS the first turn now — no status
      // slot above it and no estimated-height spacer to probe past.
      const probeY = Math.min(
        (window.innerHeight || 0) - 1,
        Math.max(0, Math.min(bottom - 1, top + 4)),
      );
      const hit = document.elementFromPoint(probeX, probeY);
      el = hit && typeof hit.closest === 'function'
        ? (hit.closest('[data-message-id]') || hit.closest(_CONVERSATION_ANCHOR_SELECTOR))
        : null;
      if (el && container.contains(el) && typeof el.getBoundingClientRect === 'function') {
        const rect = el.getBoundingClientRect();
        if (rect && Number(rect.height || 0) > 0) {
          _stampConversationAnchorIdentity(anchor, el, Number(rect.top || 0) - top);
        }
      }
    }
  } catch { /* hit-test unavailable → element stays null, restore falls back to scrollTop */ }
  if (!anchor.element) {
    // A transparent sentinel, overlay, or browser hit-test quirk can leave the
    // top-point probe without a message. The semantic window is capped at 120,
    // so pinning its first durable row is a bounded fallback that still preserves
    // exact prepend deltas (plain scrollTop cannot).
    const turnList = container._ctmConversationStructure?.turnList || container;
    const first = turnList.querySelector?.('[data-message-id]') || null;
    if (first && typeof first.getBoundingClientRect === 'function') {
      try {
        const rect = first.getBoundingClientRect();
        if (Number(rect.height || 0) > 0) {
          _stampConversationAnchorIdentity(anchor, first, Number(rect.top || 0) - top);
        }
      } catch { /* expected: a concurrently reconciled first row may disappear */ }
    }
  }
  return anchor;
}

function _syncConversationControllerAnchor(controller, container) {
  if (!controller || !container) return null;
  const prior = controller.diagnostics?.().anchor || {};
  const knownAnchor = _conversationAnchorRowByMessageId(
    container,
    prior.messageId,
    prior.pixelOffset,
  );
  const captured = _captureConversationScrollAnchor(container, knownAnchor);
  let node = captured?.element || null;
  if (node && !node.dataset?.messageId && typeof node.closest === 'function') {
    node = node.closest('[data-message-id]');
  }
  controller.setAnchor({
    messageId: node?.dataset?.messageId || null,
    pixelOffset: Number(captured?.topOffset || 0),
    followTail: captured?.followBottom !== false,
  });
  return captured;
}

// This helper is called MANY times for the SAME
// captured anchor — once per chunked-reconcile yield, again in the reconcile's
// `finally`, again after `_renderConversationWindowTurns`, again after an
// older page lands. So it must be IDEMPOTENT and CONVERGENT: it corrects the
// scroller toward the anchor row's captured `topOffset`, which is a fixed
// point (a second call moves nothing) and which ignores growth BELOW the
// anchor (a live append never moves the row the user is reading).
//
// The scrollHeight-delta correction is the last resort, for when the row is
// genuinely gone from the DOM. It is applied AT MOST ONCE per captured anchor
// (`anchor.applied`), because its baseline (`anchor.scrollHeight`) is fixed at
// capture time: applying it per yield would over-scroll by N x delta.
function _conversationAnchorNodeByTurnKey(container, turnKey) {
  const key = String(turnKey || '').trim();
  if (!key || !container || typeof container.querySelector !== 'function' || typeof CSS === 'undefined') return null;
  try { return container.querySelector(`[data-turn-key="${CSS.escape(key)}"]`); }
  catch { return null; }
}

function _restoreConversationScrollAnchor(container, anchor) {
  if (!container || !anchor) return;
  if (anchor.followBottom) {
    if (container._ctmFollow) container._ctmFollow.follow(); else container.scrollTop = container.scrollHeight; // Pin AND keep pinning (ResizeObserver) while placeholders settle
    return;
  }
  const isConnected = node => !!node
    && node.isConnected !== false
    && (typeof container.contains !== 'function' || container.contains(node));
  // No captured identity at all means there was no content-anchored reading
  // position to preserve (an empty or chrome-only scroller).
  if (!anchor.element && !anchor.messageId && !anchor.turnKey) return;
  let el = isConnected(anchor.element) ? anchor.element : null;
  if (!el) el = _conversationAnchorRowByMessageId(container, anchor.messageId, anchor.topOffset);
  if (!el) el = _conversationAnchorNodeByTurnKey(container, anchor.turnKey);
  if (el && isConnected(el) && typeof el.getBoundingClientRect === 'function') {
    let containerRect = null;
    let rect = null;
    try {
      containerRect = container.getBoundingClientRect && container.getBoundingClientRect();
      rect = el.getBoundingClientRect();
    } catch { /* expected: layout probes race conversation DOM replacement */ }
    if (!containerRect || !rect) return;
    const drift = (Number(rect.top || 0) - Number(containerRect.top || 0)) - Number(anchor.topOffset || 0);
    if (Number.isFinite(drift) && Math.abs(drift) > 0.5) {
      container.scrollTop = Math.max(0, Number(container.scrollTop || 0) + drift);
    }
    anchor.element = el;
    return;
  }
  if (anchor.applied === true) return;
  const delta = Number(container.scrollHeight || 0) - Number(anchor.scrollHeight || 0);
  if (!Number.isFinite(delta) || Math.abs(delta) < 0.5) return;
  anchor.applied = true;
  container.scrollTop = Math.max(0, Number(container.scrollTop || 0) + delta);
}

function _isPromptTurnContainer(container) {
  return !!(container && container.dataset && (container.dataset.turnMode === 'conversation' || container.dataset.turnMode === 'review'));
}

// The newest prompt-turn card in a container: the badge/chip owner, not a turn builder.
function _latestConversationTurnNode(container) {
  if (!container || !container.children) return null;
  for (let i = container.children.length - 1; i >= 0; i--) {
    const child = container.children[i];
    if (!child || !child.classList || !child.classList.contains('prompt-turn')) continue;
    if (child.classList.contains('setup-turn')) continue;
    return child;
  }
  return null;
}

function _collapsePromptTurns(container) {
  if (!container || !container.children || !MR || typeof MR.setPromptTurnExpanded !== 'function') return;
  for (const child of Array.from(container.children)) {
    if (child && child.classList && child.classList.contains('prompt-turn')) MR.setPromptTurnExpanded(child, false);
  }
}

function _conversationEffectiveStatus(sessionId) {
  const session = (typeof state !== 'undefined' && state?.sessions?.get)
    ? state.sessions.get(sessionId)
    : null;
  if (!session) return '';
  try {
    if (typeof getSessionStatus === 'function') {
      const effective = getSessionStatus(session);
      const cls = effective && (effective.cls || effective.status || effective.label);
      if (cls) return String(cls).toLowerCase();
    }
  } catch {}
  const raw = session._streamStatus || session.status || session.meta?.status || '';
  if (typeof normalizeLiveSessionStatus === 'function') {
    try { return String(normalizeLiveSessionStatus(raw) || '').toLowerCase(); } catch {}
  }
  return String(raw || '').toLowerCase();
}

function _conversationSessionIsRunning(sessionId) {
  return _conversationEffectiveStatus(sessionId) === 'running';
}

function _clearPromptTurnRecencyBadges(container) {
  if (!container || !container.querySelectorAll) return;
  for (const badge of Array.from(container.querySelectorAll('.prompt-turn-recency-badge'))) {
    if (typeof badge.remove === 'function') badge.remove();
    else if (badge.parentNode) badge.parentNode.removeChild(badge);
  }
  for (const turn of Array.from(container.querySelectorAll('.prompt-turn.latest-prompt-turn, .prompt-turn.running-prompt-turn'))) {
    turn.classList.remove('latest-prompt-turn', 'running-prompt-turn');
  }
}

// The status badge (MR.buildTurns' badge vocabulary — see
// message-renderer.js _turnBadgesHtml) OWNS the "Running" text; this recency
// mechanism only ever adds a SEPARATE "Latest" chip now, never its own
// "Running" one, so a running latest turn never shows two "Running" chips in
// its meta row. The 'running-prompt-turn' CSS class (drives other running-
// specific styling) is still set — only the duplicate TEXT badge is removed.
function _refreshLatestPromptTurnStatus(sessionId, container) {
  if (!_isPromptTurnContainer(container)) return null; if (window.CTMConvComposer) window.CTMConvComposer.sync(sessionId);
  _clearPromptTurnRecencyBadges(container);
  const latest = _latestConversationTurnNode(_conversationTurnListTarget(container)); // turns live in the turn list, not the scroller
  if (!latest) return null;
  latest.classList.add('latest-prompt-turn');
  // In a DETACHED window the last resident card is not the newest turn: no Running pill/Latest chip.
  const detached = _conversationTimelineDiagnostics(sessionId)?.newerVerdict === true; // read-only: never creates a controller
  const running = _conversationSessionIsRunning(sessionId) && !detached;
  if (detached) latest.classList.remove('latest-prompt-turn');
  if (running) latest.classList.add('running-prompt-turn');
  const state = latest._turnState; // a status flip re-derives the card's own Running pill without a re-mint
  if (state) { MR.recomputeTurnStatus(state, { runtimeLive: running, latestTurnId: detached ? '' : String(state.key || '').slice(5), sessionId }); MR.refreshPromptTurnMeta(latest, state); }
  const meta = latest.querySelector('.prompt-turn-meta');
  if (meta && typeof document !== 'undefined' && !running && !detached) {
    const badge = document.createElement('span');
    badge.className = 'prompt-turn-badge prompt-turn-recency-badge latest';
    badge.textContent = 'Latest';
    badge.title = 'Most recent prompt in this conversation';
    meta.insertBefore(badge, meta.firstChild || null);
  }
  return latest;
}

function _refreshConversationLatestPromptForSession(sessionId) {
  if (!sessionId || typeof document === 'undefined') return null;
  const container = document.querySelector(`.conversation-view[data-session-id="${CSS.escape(sessionId)}"]`);
  return container ? _refreshLatestPromptTurnStatus(sessionId, container) : null;
}

function _removePromptTurnEmpty(body) {
  if (!body || !body.children) return;
  for (const child of Array.from(body.children)) {
    if (child && child.classList && child.classList.contains('prompt-turn-empty')) child.remove();
  }
}

function _conversationPromptTextKey(text) {
  return String(text || '').replace(/\s+/g, ' ').trim();
}

function _conversationEventTimestampMs(evt) {
  const raw = evt && evt.timestamp;
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  if (typeof raw === 'string' && /^\d{10,}$/.test(raw.trim())) {
    const numeric = Number(raw.trim());
    if (Number.isFinite(numeric)) return numeric;
  }
  const parsed = Date.parse(raw || '');
  return Number.isFinite(parsed) ? parsed : 0;
}

function _conversationEventRole(evt) {
  const role = String(evt?.data?.type || evt?.eventType || evt?.type || evt?.role || '').trim();
  return role === 'user' || role === 'assistant' ? role : '';
}

function _conversationEventTextKey(evt) {
  return _conversationPromptTextKey(evt?.data?.text ?? evt?.text ?? evt?.message ?? '');
}

// _parentUuidSeen and
// _messageFingerprintSeen are long-lived per-session dedup Sets that previously had no
// cap -- a session left open long enough to accumulate more than STREAM_SEEN_SET_LIMIT
// distinct dedup keys grew that Set for the rest of the tab's life. This bounded set keeps
// the Set/Map `.has`/`.add` surface every call site already uses, evicting the OLDEST key
// (insertion order, a Map's native iteration order) once the cap is exceeded. Semantics on
// eviction: an evicted key that reappears later is treated as unseen and can re-render --
// acceptable, because this is same-turn duplicate-delivery dedup, not an integrity
// guarantee, and a session generating 5000+ distinct dedup keys is already far past the
// window where the original duplicate could resurface.
const STREAM_SEEN_SET_LIMIT = 5000;
function _createBoundedSeenSet(limit) {
  const cap = Math.max(1, Number(limit) || STREAM_SEEN_SET_LIMIT);
  const map = new Map();
  return {
    has(key) { return map.has(key); },
    add(key) {
      if (map.has(key)) { map.delete(key); map.set(key, true); return this; }
      map.set(key, true);
      if (map.size > cap) {
        const oldestKey = map.keys().next().value;
        map.delete(oldestKey);
      }
      return this;
    },
  };
}

// djb2-style string hash,
// cloned from index.html's _promptFingerprintFromPreviews idiom. Kept local to this file
// (no cross-file import mechanism exists between index.html and stream-view.js) so the
// fingerprint key below stores a fixed-size digest instead of the full message text --
// _messageFingerprintSeen is a long-lived per-session Set and previously scaled with
// every distinct message's text length for the life of the tab.
function _ctmStreamViewStringHash(str) {
  const s = String(str == null ? '' : str);
  let hash = 0;
  for (let i = 0; i < s.length; i++) {
    hash = ((hash << 5) - hash + s.charCodeAt(i)) | 0;
  }
  return Math.abs(hash);
}

function _conversationEventFingerprint(evt) {
  const role = _conversationEventRole(evt);
  const text = _conversationEventTextKey(evt);
  if (!role || !text) return '';
  const ts = _conversationEventTimestampMs(evt);
  if (!ts) return '';
  return [role, String(ts), _ctmStreamViewStringHash(text)].join('\u001f');
}

function _conversationMessageFingerprintSet(sessionId, create) {
  const id = String(sessionId || '').trim();
  if (!id) return null;
  let seen = _streamState._messageFingerprintSeen.get(id);
  if (!seen && create) {
    seen = _createBoundedSeenSet(STREAM_SEEN_SET_LIMIT);
    _streamState._messageFingerprintSeen.set(id, seen);
  }
  return seen || null;
}

// The server-stamped canonical id (lib/message-identity.js), prefixed so it can
// never collide with a roletstext fingerprint. Present on primed/
// paginated messages (via _messagesToEvents); absent on raw live stream events,
// which then fall back to the fingerprint exactly as before. This is the single
// source of identity that lets a turn dedup even when its two copies carry
// different timestamps — the case the fingerprint structurally cannot catch.
function _conversationEventServerId(evt) {
  const id = String(evt?.id ?? evt?.data?.id ?? '').trim();
  return id ? `id${id}` : '';
}

function _markConversationEventSeen(sessionId, evt) {
  const seen = _conversationMessageFingerprintSet(sessionId, true);
  if (!seen) return false;
  let marked = false;
  const serverId = _conversationEventServerId(evt);
  if (serverId) { seen.add(serverId); marked = true; }
  const fingerprint = _conversationEventFingerprint(evt);
  if (fingerprint) { seen.add(fingerprint); marked = true; }
  return marked;
}

// Strangler telemetry: record a dedup the role+ts+text fingerprint caught that the
// server-stamped id did NOT. While this stays 0 across a soak, the fingerprint is
// provably redundant and can be removed. Read window._ctmFingerprintOnlyDedup.
function _recordFingerprintOnlyDedup(role) {
  try {
    const root = (typeof window !== 'undefined') ? window : globalThis;
    if (!root._ctmFingerprintOnlyDedup) root._ctmFingerprintOnlyDedup = { count: 0, byRole: {}, _lastWarnAt: 0 };
    const t = root._ctmFingerprintOnlyDedup;
    t.count += 1;
    const r = role || 'unknown';
    t.byRole[r] = (t.byRole[r] || 0) + 1;
    const now = (typeof Date !== 'undefined' && Date.now) ? Date.now() : 0;
    if (now - (t._lastWarnAt || 0) > 2000) {
      t._lastWarnAt = now;
      try { console.warn('[convo-dedup] fingerprint-only catch role=' + r + ' total=' + t.count + ' (server id did not match)'); } catch { /* expected: diagnostic console access may be unavailable */ }
    }
  } catch { /* expected: diagnostics must not affect conversation deduplication */ }
}

function _conversationEventAlreadySeen(sessionId, evt) {
  const seen = _conversationMessageFingerprintSet(sessionId, false);
  if (!seen) return false;
  const serverId = _conversationEventServerId(evt);
  if (serverId && seen.has(serverId)) return true;
  const fingerprint = _conversationEventFingerprint(evt);
  if (fingerprint && seen.has(fingerprint)) {
    _recordFingerprintOnlyDedup(_conversationEventRole(evt));
    return true;
  }
  return false;
}

function _conversationStampPromptTurn(turn, evt) {
  if (!turn || !turn.dataset || !evt || !MR || typeof MR.isConversationPromptEvent !== 'function') return;
  if (!MR.isConversationPromptEvent(evt)) return;
  const key = _conversationEventTextKey(evt);
  if (key) turn.dataset.promptTextKey = key;
  const ts = _conversationEventTimestampMs(evt);
  if (ts) turn.dataset.promptTimestampMs = String(ts);
}

function _conversationPromptTurnTextKey(turn) {
  if (!turn || !turn.querySelector) return '';
  const existing = turn.dataset && turn.dataset.promptTextKey;
  if (existing) return existing;
  const textEl = turn.querySelector('.prompt-turn-prompt .msg-text');
  return _conversationPromptTextKey(textEl ? textEl.textContent : '');
}

function _conversationPromptTurnTimestampMs(turn) {
  if (!turn || !turn.dataset) return 0;
  const stored = Number(turn.dataset.promptTimestampMs || 0);
  if (Number.isFinite(stored) && stored > 0) return stored;
  return 0;
}

function _findDuplicateConversationPromptTurn(container, evt) {
  if (!_isPromptTurnContainer(container)) return null;
  if (!MR || typeof MR.isConversationPromptEvent !== 'function' || !MR.isConversationPromptEvent(evt)) return null;
  const key = _conversationEventTextKey(evt);
  if (!key) return null;
  const ts = _conversationEventTimestampMs(evt);
  const children = Array.from(container.children || []);
  let checkedPromptTurns = 0;
  for (let i = children.length - 1; i >= 0 && checkedPromptTurns < 6; i -= 1) {
    const turn = children[i];
    if (!turn || !turn.classList || !turn.classList.contains('prompt-turn')) continue;
    if (turn.classList.contains('setup-turn')) continue;
    checkedPromptTurns += 1;
    if (_conversationPromptTurnTextKey(turn) !== key) continue;
    const existingTs = _conversationPromptTurnTimestampMs(turn);
    if (ts && existingTs) {
      if (Math.abs(ts - existingTs) <= 5000) return turn;
      continue;
    }
    // Missing timestamps only happen in legacy/import fallback paths. Keep this
    // conservative: dedup only the current tail prompt so a user can still send
    // the same short command again later.
    if (checkedPromptTurns === 1) return turn;
  }
  return null;
}

function _firstConversationContentChild(container) {
  for (const child of Array.from(container?.children || [])) {
    if (!_isConversationControlNode(child)) return child;
  }
  return null;
}

// ─────────────────────────────────────────────────────────────────────────
// The Conversation tab's ONE turn-building path:
//   timeline store (contract-v4 TurnRecords) -> MR.buildTurns -> _mintConversationTurnNode.
// A live row enters the store (store.mergeLiveRow, folded by turnId) and re-projects the turn it
// changed; nothing is appended to "the newest turn in the DOM". `_mintConversationTurnNode` is
// the only caller of MR.createConversationTurn in this file (lint/source-pins.json pins that).
// ─────────────────────────────────────────────────────────────────────────

// A turn's record as the event envelope the seen-set / prompt-key helpers read.
function _conversationRecordEvent(record) {
  const role = String(record?.role || 'user');
  return {
    type: role,
    kind: record?.kind || '',
    provenance: record?.provenance || '',
    id: String(record?.stableKey || record?.id || ''),
    turnId: record?.turnId || '',
    timestamp: record?.timestamp || '',
    data: { ...(record || {}), type: role },
  };
}

// Everything a turn holds was delivered: a live re-delivery of the same row must not render twice.
function _markConversationTurnSeen(sessionId, turn) {
  const mark = (record) => { if (record) _markConversationEventSeen(sessionId, _conversationRecordEvent(record)); };
  mark(turn.prompt);
  for (const entry of turn._order || []) {
    mark(entry.record);
    for (const key of entry.record?.stableKeys || []) _markConversationEventSeen(sessionId, { id: key });
  }
}

// Identity/loader stamps a minted node needs from the client (the renderer stamps the ids).
function _stampConversationTurnNode(node, turn, sessionId) {
  if (!node) return node;
  if (turn.prompt) _conversationStampPromptTurn(node, _conversationRecordEvent(turn.prompt));
  return MR.attachTurnOverflowLoaders(node, turn, _conversationOverflowOptions(sessionId));
}

function _mintConversationTurnNode(turn, ctx, options = {}) {
  const sessionId = String(ctx?.sessionId || '');
  const node = MR.createConversationTurn(turn, { expanded: !!options.expanded || MR.conversationTurnOpenByDefault(turn, ctx, sessionId), answerPreview: true, ctx, sessionId }); // The latest/running turn opens unless the owner chose otherwise; collapsed turns preview their answer
  return _stampConversationTurnNode(node, turn, sessionId);
}

// Status context for a set of turns: the newest non-setup turn is "latest" only when the window
// reaches the tail (a window scrolled back into history has no latest turn: '' matches nothing).
function _conversationTurnCtx(sessionId, convView, turnRecords) {
  const controller = convView ? _conversationController(sessionId, convView) : null;
  const tail = [...(turnRecords || [])].reverse().find(turn => turn && turn.kind !== 'setup');
  const atTail = !controller || !controller.hasNewer();
  return {
    runtimeLive: _conversationSessionIsRunning(sessionId),
    latestTurnId: atTail && tail ? String(tail.turnId) : '',
    importState: convView ? _conversationImportState(convView) : 'in_sync',
    sessionId: String(sessionId || ''),
  };
}

async function _mintConversationTurns(container, sessionId, turns, ctx, options = {}) {
  const isCurrent = typeof options.isCurrent === 'function' ? options.isCurrent : () => true;
  let batchStartedAt = Date.now();
  for (let index = 0; index < turns.length; index += 1) {
    if (!isCurrent()) return false;
    const node = _mintConversationTurnNode(turns[index], ctx);
    if (node) {
      container.appendChild(node);
      _linkConversationDocumentReferences(container, node);
      _markConversationTurnSeen(sessionId, turns[index]);
    }
    if (Date.now() - batchStartedAt >= 8) {
      await _conversationRenderYield();
      batchStartedAt = Date.now();
    }
  }
  if (!isCurrent()) return false;
  _refreshLatestPromptTurnStatus(sessionId, container); if (typeof SessionUpdateRuns !== 'undefined' && SessionUpdateRuns.bindSessionUpdateRuns) SessionUpdateRuns.bindSessionUpdateRuns(container); // Idempotent; safe on the transient mint container and the live list
  return true;
}

// TurnRecords (the window, or the turns a live row changed) -> nodes in `container`.
async function _populateConversationTurnsFromRecords(container, sessionId, turnRecords, options = {}) {
  const ctx = {
    runtimeLive: _conversationSessionIsRunning(sessionId),
    latestTurnId: options.latestTurnId !== undefined
      ? options.latestTurnId
      : String([...(turnRecords || [])].reverse().find(turn => turn && turn.kind !== 'setup')?.turnId || ''),
    importState: options.importState === 'store_behind' ? 'store_behind' : 'in_sync',
    sessionId,
  };
  const turns = MR.buildTurns(turnRecords || [], ctx);
  return _mintConversationTurns(container, sessionId, turns, ctx, options);
}

// Row-shaped events (Review-shaped history and spec fixtures) -> the same builder, the same mint.
function _conversationTurnsFromEvents(sessionId, events, importState) {
  const droppedToolEvents = [];
  const records = [];
  for (const evt of events || []) {
    const record = _conversationProjectionRecord(evt);
    if (MR.isToolActivityEvent(evt, record)) droppedToolEvents.push(evt);
    else records.push(record);
  }
  const ctx = {
    runtimeLive: _conversationSessionIsRunning(sessionId),
    latestTurnId: null,
    importState: importState === 'store_behind' ? 'store_behind' : 'in_sync',
    sessionId,
  };
  const turns = MR.buildTurns(records, ctx);
  const latest = [...turns].reverse().find(turn => turn.type !== 'setup');
  if (latest) {
    ctx.latestTurnId = String(latest.key || '').startsWith('turn:') ? latest.key.slice(5) : null;
    for (const turn of turns) MR.recomputeTurnStatus(turn, ctx);
  }
  return { turns, ctx, droppedToolEvents };
}

// `.conversation-view` builds its scroller structure (chrome,
// sentinel, placeholder, turnList) EAGERLY at creation (createConversationView
// calls _ensureConversationWindowStructure up front). A caller that appends
// turns directly onto `.conversation-view` clobbers that structure, so resolve
// to the turnList the same way every other render path does.
function _conversationTurnListTarget(container) {
  // Only redirect when the scroller structure ALREADY exists (the real
  // createConversationView scenario) — never force-create it for a bare
  // `.conversation-view` div a caller built by hand.
  if (container?.classList?.contains?.('conversation-view') && container._ctmConversationStructure) {
    return container._ctmConversationStructure.turnList || container;
  }
  return container;
}

// Populate a container from row-shaped events. Not used by the live tab (which projects its
// timeline store); kept for row-shaped fixtures and Review-shaped history.
function populateConversationView(rawContainer, events) {
  const container = _conversationTurnListTarget(rawContainer);
  // Keeps children 0/1 (older-lane sentinel/placeholder).
  for (const node of Array.from(container.children || [])) {
    if (!_isConversationControlNode(node)) node.remove();
  }
  if (container.dataset) container.dataset.turnMode = container.dataset.turnMode || 'conversation';
  const sessionId = container.dataset?.sessionId || '';
  if (!events || events.length === 0) {
    _renderConversationState(rawContainer, 'No transcript messages found for this session.');
    rawContainer.scrollTop = rawContainer.scrollHeight; // the real overflow:auto scroller
    return;
  }
  const { turns, ctx, droppedToolEvents } = _conversationTurnsFromEvents(sessionId, events, _conversationImportState(container));
  for (const turn of turns) {
    const node = _mintConversationTurnNode(turn, ctx);
    if (!node) continue;
    container.appendChild(node);
    _linkConversationDocumentReferences(container, node);
    _markConversationTurnSeen(sessionId, turn);
  }
  for (const evt of droppedToolEvents) _markConversationEventSeen(sessionId, evt);
  _refreshLatestPromptTurnStatus(sessionId, container);
  rawContainer.scrollTop = rawContainer.scrollHeight; // the real overflow:auto scroller
}

function _conversationRenderYield() {
  return typeof ctmYield === 'function' ? ctmYield() : Promise.resolve();
}

function _conversationTopLevelKey(node) {
  if (!node || !node.dataset) return '';
  // A prompt-turn (including the setup group) keys on data-turn-key
  // (set by MR.createConversationTurn from Turn.key) so a re-projected
  // window reconciles the SAME setup node instead of minting a new one.
  const turnKey = String(node.dataset.turnKey || '').trim();
  if (turnKey) return `turn-node:${turnKey}`;
  const id = String(node.dataset.messageId || '').trim();
  if (id) return `message:${id}`;
  return '';
}

function _conversationNodeFingerprint(node) {
  if (!node) return '';
  return `${String(node.className || '')}\n${String(node.textContent || '')}`;
}

function _isConversationControlNode(node) {
  const classes = String(node?.className || '').split(/\s+/);
  // The older-history sentinel and its in-flight placeholder are the first
  // two children of `.conversation-turn-list`. They are structure, not
  // transcript — the reconciler must never remove or count them.
  return classes.includes('conversation-older-sentinel')
    || classes.includes('conversation-older-placeholder')
    || classes.includes('conversation-syncing-chip')
    || classes.includes('conversation-history-banner')
    || classes.includes('conversation-freshness-chip');
}

function _setConversationDisclosureClass(node, className, enabled) {
  if (!node?.classList) return;
  if (enabled) node.classList.add(className);
  else node.classList.remove(className);
}

function _copyConversationDisclosureState(existing, staged) {
  if (!existing || !staged) return;

  // A fetched page owns transcript content; the browser owns disclosure choices. Carry those
  // choices onto the staged node before fingerprinting so a refresh neither looks like a content
  // change solely because the user expanded it nor resets the choice when content really changed.
  if (existing.classList?.contains('prompt-turn') && staged.classList?.contains('prompt-turn')) {
    const expanded = existing.classList.contains('expanded');
    if (MR && typeof MR.setPromptTurnExpanded === 'function') {
      MR.setPromptTurnExpanded(staged, expanded);
    } else {
      _setConversationDisclosureClass(staged, 'expanded', expanded);
      staged.querySelector?.('.prompt-turn-header')?.setAttribute('aria-expanded', expanded ? 'true' : 'false');
    }
  }

  if (typeof existing.querySelectorAll !== 'function' || typeof staged.querySelectorAll !== 'function') return;

  const expandedSelector = [
    '.thought-group',
    '.review-msg.skill-body',
    '.review-msg.local-cmd',
    '.review-msg.tool-result',
    '.review-msg.summary',
  ].join(',');
  const existingExpanded = Array.from(existing.querySelectorAll(expandedSelector));
  const stagedExpanded = Array.from(staged.querySelectorAll(expandedSelector));
  for (let i = 0; i < Math.min(existingExpanded.length, stagedExpanded.length); i += 1) {
    const expanded = existingExpanded[i].classList.contains('expanded');
    _setConversationDisclosureClass(stagedExpanded[i], 'expanded', expanded);
    const header = stagedExpanded[i].querySelector?.(':scope > .msg-header, :scope > .thought-group-header');
    if (header?.hasAttribute('aria-expanded')) {
      header.setAttribute('aria-expanded', expanded ? 'true' : 'false');
    }
  }

  const existingExpandButtons = Array.from(existing.querySelectorAll('.msg-expand'));
  const stagedExpandButtons = Array.from(staged.querySelectorAll('.msg-expand'));
  for (let i = 0; i < Math.min(existingExpandButtons.length, stagedExpandButtons.length); i += 1) {
    const existingText = existingExpandButtons[i].previousElementSibling;
    const stagedText = stagedExpandButtons[i].previousElementSibling;
    if (!existingText?.classList || !stagedText?.classList) continue;
    const expanded = !existingText.classList.contains('collapsed');
    _setConversationDisclosureClass(stagedText, 'collapsed', !expanded);
    stagedExpandButtons[i].textContent = expanded ? 'Show less' : 'Show more';
  }

  const existingCollapsibles = Array.from(existing.querySelectorAll('.conv-collapsible'));
  const stagedCollapsibles = Array.from(staged.querySelectorAll('.conv-collapsible'));
  for (let i = 0; i < Math.min(existingCollapsibles.length, stagedCollapsibles.length); i += 1) {
    const existingBody = existingCollapsibles[i].lastElementChild;
    const stagedBody = stagedCollapsibles[i].lastElementChild;
    if (!existingBody || !stagedBody) continue;
    const expanded = existingBody.style.display !== 'none';
    stagedBody.style.display = expanded ? 'block' : 'none';
    const chevron = stagedCollapsibles[i].querySelector?.('.conv-chevron');
    if (chevron) chevron.style.transform = expanded ? 'rotate(90deg)' : '';
  }
}

function _reconcileConversationPageDomLegacy(container, staged) {
  const startedAt = performance.now();
  const anchor = _captureConversationScrollAnchor(container);
  const existingByKey = new Map();
  for (const node of Array.from(container.children || [])) {
    const key = _conversationTopLevelKey(node);
    if (key) existingByKey.set(key, node);
  }
  const stagedNodes = Array.from(staged.children || []);
  const hasStableKeys = stagedNodes.some((node) => !!_conversationTopLevelKey(node));
  _removeConversationState(container);

  if (!hasStableKeys || !_conversationViewHasTranscriptContent(container)) {
    for (const node of Array.from(container.children || [])) {
      if (!_isConversationControlNode(node)) node.remove();
    }
    for (const node of stagedNodes) container.appendChild(node);
    _restoreConversationScrollAnchor(container, anchor);
    _recordRenderSpan('render.reconcile', startedAt);
    return true;
  }

  const finalNodes = [];
  for (const stagedNode of stagedNodes) {
    const key = _conversationTopLevelKey(stagedNode);
    const existing = key ? existingByKey.get(key) : null;
    if (!existing) {
      finalNodes.push(stagedNode);
      continue;
    }
    _copyConversationDisclosureState(existing, stagedNode);
    if (_conversationNodeFingerprint(existing) !== _conversationNodeFingerprint(stagedNode)) {
      existing.replaceWith(stagedNode);
      finalNodes.push(stagedNode);
    } else {
      finalNodes.push(existing);
    }
    existingByKey.delete(key);
  }
  // A latest-turn page is bounded. Existing keyed rows may be an older page or
  // an unacknowledged live event, so absence is not a deletion contract.
  for (const node of existingByKey.values()) finalNodes.push(node);
  for (let index = 0; index < finalNodes.length; index += 1) {
    const transcriptNodes = Array.from(container.children || [])
      .filter(node => !_isConversationControlNode(node));
    const current = transcriptNodes[index] || null;
    if (current !== finalNodes[index]) container.insertBefore(finalNodes[index], current);
  }
  _restoreConversationScrollAnchor(container, anchor);
  _recordRenderSpan('render.reconcile', startedAt);
  return true;
}

function _conversationReconcileBudgetEnabled() {
  return !(typeof window !== 'undefined' && window.CTM_CONVO_RECONCILE_BUDGET === '0');
}

async function _reconcileConversationPageDom(container, staged, options) {
  if (!_conversationReconcileBudgetEnabled()) {
    return _reconcileConversationPageDomLegacy(container, staged);
  }
  const opts = options || {};
  const token = Number(container?._ctmConversationReconcileToken || 0) + 1;
  container._ctmConversationReconcileToken = token;
  const isCurrent = () => (
    container._ctmConversationReconcileToken === token
    && (typeof opts.isCurrent !== 'function' || opts.isCurrent())
  );
  const budget = typeof createSliceBudget === 'function'
    ? createSliceBudget({ budgetMs: 8 })
    : null;
  budget?.start();
  const yieldIfNeeded = async () => {
    if (!isCurrent()) return false;
    if (!budget?.shouldYield()) return true;
    // Reconciliation may have already moved or removed rows above the visible
    // anchor. Restore before yielding so the browser never paints that
    // intermediate layout as a one-turn jump.
    _restoreConversationScrollAnchor(scrollContainer, anchor);
    await budget.yield();
    return isCurrent();
  };
  const beforeMutation = async () => {
    if (!(await yieldIfNeeded())) return false;
    return isCurrent();
  };

  const startedAt = performance.now();
  const scrollContainer = opts.scrollContainer || container;
  const anchor = _captureConversationScrollAnchor(scrollContainer);
  const existingByKey = new Map();
  let hasTranscriptContent = false;
  for (const node of Array.from(container.children || [])) {
    const key = _conversationTopLevelKey(node);
    if (key) existingByKey.set(key, node);
    if (
      node
      && !_isConversationControlNode(node)
      && !node.dataset?.conversationState
    ) hasTranscriptContent = true;
    if (!(await yieldIfNeeded())) return false;
  }
  const stagedNodes = Array.from(staged.children || []);
  let hasStableKeys = false;
  for (const node of stagedNodes) {
    if (_conversationTopLevelKey(node)) hasStableKeys = true;
    if (!(await yieldIfNeeded())) return false;
  }
  const replaceAll = !hasStableKeys || !hasTranscriptContent;
  const finalNodes = [];
  const replacements = [];

  if (!replaceAll) {
    for (const stagedNode of stagedNodes) {
      const key = _conversationTopLevelKey(stagedNode);
      const existing = key ? existingByKey.get(key) : null;
      if (!existing) {
        finalNodes.push(stagedNode);
      } else {
        _copyConversationDisclosureState(existing, stagedNode);
        if (_conversationNodeFingerprint(existing) !== _conversationNodeFingerprint(stagedNode)) {
          replacements.push({ existing, stagedNode });
          finalNodes.push(stagedNode);
        } else {
          finalNodes.push(existing);
        }
        existingByKey.delete(key);
      }
      if (!(await yieldIfNeeded())) return false;
    }
  } else {
    for (const stagedNode of stagedNodes) {
      finalNodes.push(stagedNode);
      if (!(await yieldIfNeeded())) return false;
    }
  }
  if (!isCurrent()) return false;

  if (!replaceAll && !opts.removeOmitted) {
    for (const node of existingByKey.values()) finalNodes.push(node);
  }
  const removals = Array.from(container.children || []).filter((node) => {
    const isState = !!node?.dataset?.conversationState
      || String(node?.className || '').split(/\s+/).includes('conversation-state');
    const omittedFromAuthoritativeWindow = opts.removeOmitted
      && existingByKey.has(_conversationTopLevelKey(node));
    return isState
      || (replaceAll && !_isConversationControlNode(node))
      || omittedFromAuthoritativeWindow;
  });
  for (const node of removals) {
    if (!(await beforeMutation())) return false;
    if (typeof node.remove === 'function') node.remove();
    else if (typeof container.removeChild === 'function') container.removeChild(node);
    if (!isCurrent()) return false;
  }
  for (const operation of replacements) {
    if (!(await beforeMutation())) return false;
    operation.existing.replaceWith(operation.stagedNode);
    if (!isCurrent()) return false;
  }
  for (let index = 0; index < finalNodes.length; index += 1) {
    const transcriptNodes = Array.from(container.children || [])
      .filter(node => !_isConversationControlNode(node));
    const current = transcriptNodes[index] || null;
    const node = finalNodes[index];
    if (current === node) continue;
    if (!(await beforeMutation())) return false;
    container.insertBefore(node, current);
    if (!isCurrent()) return false;
  }
  if (!isCurrent()) return false;
  _restoreConversationScrollAnchor(scrollContainer, anchor);
  _recordRenderSpan('render.reconcile', startedAt);
  return true;
}

// --- WS Integration ---

function subscribeToStream(ws, sessionId) {
  if (!ws || ws.readyState !== 1) return;
  ws.send(JSON.stringify({ type: 'subscribe-stream', sessionId }));
}

function unsubscribeFromStream(ws, sessionId) {
  if (!ws || ws.readyState !== 1) return;
  ws.send(JSON.stringify({ type: 'unsubscribe-stream', sessionId }));
  // View switching is projection-only. Keep the primed DOM and reducer state;
  // a reconnect stream-init supplies deltas, while explicit refresh/session
  // destruction uses _resetPrimingState.
}

function _normalizeStreamInitEvent(evt, initMsg, domId) {
  if (!evt || typeof evt !== 'object') return null;
  const eventType = evt.eventType || evt.type || evt.data?.type || evt.role || '';
  const data = Object.assign({}, evt.data || {});
  if (eventType && !data.type && eventType !== 'stream-event') data.type = eventType;
  if (evt.text != null && data.text == null) data.text = evt.text;
  if (evt.parentUuid && !data.parentUuid) data.parentUuid = evt.parentUuid;
  if (evt.toolUses && !data.toolUses) data.toolUses = evt.toolUses;
  return Object.assign({}, evt, {
    type: evt.type || 'stream-event',
    eventType,
    sessionId: evt.sessionId || initMsg.sessionId || domId,
    ctmSessionId: evt.ctmSessionId || initMsg.ctmSessionId || domId,
    data,
  });
}

function _streamInitEvents(msg, domId) {
  if (!msg || !Array.isArray(msg.events) || msg.events.length === 0) return [];
  const events = [];
  for (const evt of msg.events) {
    const normalized = _normalizeStreamInitEvent(evt, msg, domId);
    if (normalized && !MR.isToolActivityEvent(normalized)) events.push(normalized);
  }
  return events;
}

function _queuePendingStreamEvents(sessionId, events) {
  if (!events || events.length === 0) return;
  let queue = _streamState._pendingEvents.get(sessionId);
  if (!queue) { queue = []; _streamState._pendingEvents.set(sessionId, queue); }
  const timeline = _conversationTimelineDiagnostics(sessionId)?.timeline || null;
  for (const event of events) {
    queue.push({
      event,
      timeline: timeline?.identity != null ? { ...timeline } : null,
    });
  }
  if (queue.length > 500) queue.splice(0, queue.length - 500);
}

function _applyOrQueueInitialStreamEvents(sessionId, container, events) {
  if (!container || !events || events.length === 0) return;
  const priming = _streamState._priming.get(sessionId);
  const primed = _streamState._primed.get(sessionId) && _streamState._primedTarget.get(sessionId) === container;
  if (primed && !priming) {
    for (const evt of events) _applyStreamEvent(sessionId, container, evt);
    return;
  }
  _queuePendingStreamEvents(sessionId, events);
}

function handleStreamMessage(msg, rootOperation = null) {
  msg = _normalizeStreamEnvelope(msg);
  if (!msg) return;
  // DOM conversation-views are keyed by CTM session ID, not agent session ID.
  // Use ctmSessionId when available, fall back to sessionId.
  const _domId = msg.ctmSessionId || msg.sessionId;
  if (msg.type === 'stream-init') {
    const initEvents = _streamInitEvents(msg, _domId);
    const container = document.querySelector(`.conversation-view[data-session-id="${CSS.escape(_domId)}"]`);
    if (container) {
      // Always prime from HTTP because the server ring buffer only holds the
      // recent tail. Keep stream-init.events as hot deltas, though: terminal
      // output can already show a just-produced answer while the provider JSONL
      // import/cache still lags behind.
      _applyOrQueueInitialStreamEvents(_domId, container, initEvents);
      _primeConversationView(_domId, container);
    }
  } else if (msg.type === 'stream-event') {
    if (MR.isToolActivityEvent(msg)) return; // tool activity never reaches a conversation surface
    const eventType = msg.data?.type || msg.role || msg.eventType || '';
    if (_streamState._tooltipActiveSessionId === _domId && ['user', 'assistant', 'summary'].includes(eventType)) {
      _refreshVisibleStreamTooltip(eventType === 'summary' ? 50 : 250);
    }
    if (typeof scheduleStandupRefresh === 'function' && ['user', 'assistant', 'summary', 'turn_complete'].includes(eventType)) {
      const delay = eventType === 'summary' ? 75 : eventType === 'user' ? 200 : 700;
      scheduleStandupRefresh(delay, 'stream-event:' + eventType);
    }
    const container = document.querySelector(`.conversation-view[data-session-id="${CSS.escape(_domId)}"]`);
    if (!container) _syncPromptNavFromStreamEvent(_domId, msg);
    if (container) {
      // If we haven't finished priming yet, queue the event and replay it later.
      // Otherwise a stream-event that arrives mid-prime can either duplicate a
      // row that the HTTP prime is about to render OR appear before history
      // that belongs above it.
      if (!_streamState._primed.get(_domId)) {
        _queuePendingStreamEvents(_domId, [msg]);
      } else {
        _applyStreamEvent(_domId, container, msg);
      }
    }
    // Also dispatch to the Review container when the user is
    // reviewing this session live. The Review page shares the same row
    // shape (`.review-msg.user/assistant/...` with `data-parent-uuid`)
    // so dedup-and-append works without any additional adapter.
    if (typeof state !== 'undefined' && state.reviewingSessionId === _domId) {
      const reviewEl = document.getElementById('review-messages');
      if (reviewEl?.dataset?.reviewState === 'provisional' && typeof _kickReviewCatchUp === 'function') {
        _kickReviewCatchUp(_domId);
      } else if (reviewEl) {
        _applyStreamEvent('__review_' + _domId, reviewEl, msg);
      }
    }
  } else if (msg.type === 'conversation-updated') {
    // Push freshness: the durable conversation store advanced. A Conv tab
    // holding a stale (catchingUp) page fetches NOW instead of riding the fallback ladder.
    _kickConversationCatchUp(_domId, msg);
    if (typeof _kickReviewCatchUp === 'function') _kickReviewCatchUp(_domId);
  } else if (msg.type === 'session-image-refs-updated') {
    // Image manifests can be repaired without advancing conversation row HWMs.
    // Force a fresh page so an already-open tab replaces stale thumbnails.
    if (typeof document === 'undefined') return;
    const sessionId = String(_domId || msg.ctmSessionId || '');
    const convView = document.querySelector(`.conversation-view[data-session-id="${CSS.escape(sessionId)}"]`);
    if (sessionId && convView) {
      _primeConversationViewHandled(sessionId, convView, { force: true, fresh: true });
    }
  } else if (msg.type === 'stream-status') {
    const rootRuntime = _getRootStreamStatusRuntime();
    if (rootRuntime?.applyWebSocketStatus(msg, rootOperation)) {
      const ctmId = msg.ctmSessionId || msg.sessionId;
      if (_streamState._tooltipActiveSessionId === ctmId) _refreshVisibleStreamTooltip(400);
    }
  }
}

function _normalizeStreamEnvelope(msg) {
  const streamRoles = new Set(['user', 'assistant', 'tool_result', 'summary']);
  if (!msg || typeof msg !== 'object') return msg;
  if (msg.type === 'stream-event') {
    const eventType = msg.eventType || msg.data?.type || msg.role || '';
    if (eventType && (!msg.data || msg.data.type !== eventType)) {
      return Object.assign({}, msg, {
        data: Object.assign({}, msg.data || {}, { type: eventType }),
      });
    }
    return msg;
  }
  if (streamRoles.has(msg.type)) {
    return Object.assign({}, msg, {
      type: 'stream-event',
      eventType: msg.type,
      data: Object.assign({}, msg.data || {}, { type: msg.data?.type || msg.type }),
    });
  }
  return msg;
}

function _streamEventType(msg) {
  return String(msg?.data?.type || msg?.role || msg?.eventType || '').trim().toLowerCase();
}

function _syncPromptNavFromStreamEvent(sessionId, msg) {
  if (!sessionId || String(sessionId).startsWith('__review_')) return;
  if (typeof state !== 'undefined' && state?.sessions?.has && !state.sessions.has(sessionId)) return;
  if (_streamEventType(msg) !== 'user') return;
  if (typeof window === 'undefined' || typeof window._ctmRecordLivePromptPreview !== 'function') return;
  window._ctmRecordLivePromptPreview(sessionId, msg?.data?.text || msg?.text || '');
}

let _streamStatusRenderTimer = null;
let _streamStatusReconciler = _streamStatusReconcilerApi?.createStreamStatusReconciler
  ? _streamStatusReconcilerApi.createStreamStatusReconciler()
  : null;
let _streamStatusQos = _browserQosApi?.createBrowserQosScheduler
  ? _browserQosApi.createBrowserQosScheduler({
      budgetMs: 8,
      onError: (error, metadata) => _reportClientError('stream-status-qos', error, metadata),
    })
  : null;
let _rootStreamStatusRuntime = null;
let _rootStreamStatusAccess = null;

function _getRootStreamStatusRuntime() {
  const access = typeof window !== 'undefined' ? window.CTMRootPrivateAccess : null;
  if (!access || !_rootPrivateRuntimeApi?.createStreamStatusRuntime) return null;
  if (_rootStreamStatusRuntime && _rootStreamStatusAccess === access) return _rootStreamStatusRuntime;
  _rootStreamStatusAccess = access;
  _rootStreamStatusRuntime = _rootPrivateRuntimeApi.createStreamStatusRuntime({
    window,
    access,
    getSocket: () => (typeof state !== 'undefined' ? state.ws : null) || window._ws,
    reconcilerApi: _streamStatusReconcilerApi,
    qosApi: _browserQosApi,
    fetch: (...args) => fetch(...args),
    applyStatus: (status, owner) => applyStreamStatus(status, owner),
    queueRender: owner => queueStreamStatusRender(owner),
    reportError: (...args) => _reportClientError(...args),
    recordSpan: (...args) => _recordRenderSpan(...args),
    document,
    isConversationActive: sessionId => _streamState.activeView.get(sessionId) === 'conversation',
    refreshPrompt: sessionId => _refreshConversationLatestPromptForSession(sessionId),
    boundResult: (promise, opts) => _boundedStreamStatusResult(promise, opts),
  });
  return _rootStreamStatusRuntime;
}

function _clearStreamRestoreStateFallback(s) {
  if (!s) return;
  s._restoreDeferredStarting = false;
  s._restoreStarting = false;
  s._restoreResuming = false;
  s._restoreStatus = '';
  if (s.meta) {
    s.meta.restoreStarting = false;
    s.meta.restore_starting = false;
    s.meta.restoreResuming = false;
    s.meta.restore_resuming = false;
    s.meta.restoreStatus = '';
    s.meta.restore_status = '';
  }
}

function _clearStreamRestoreState(s, root) {
  if (root && typeof root._ctmClearSessionRestoreState === 'function') {
    root._ctmClearSessionRestoreState(s);
    return;
  }
  _clearStreamRestoreStateFallback(s);
}

function applyStreamStatus(msg, owner = null) {
  if (!owner && typeof module === 'undefined') owner = _getRootStreamStatusRuntime()?.capture();
  if (typeof module === 'undefined' && (!owner || !owner.isCurrent())) return false;
  const status = msg && (msg.newStatus || msg.status);
  const ctmId = msg && (msg.ctmSessionId || msg.sessionId);
  if (!ctmId || !status || typeof state === 'undefined' || !state.sessions) return false;
  const s = state.sessions.get(ctmId);
  if (!s) return false;
  const root = typeof window !== 'undefined' ? window : globalThis;

  const beforeEffectiveStatus = typeof getSessionStatus === 'function'
    ? getSessionStatus(s).cls : '';
  const changed = s._streamStatus !== status;
  s._streamStatus = status;
  s._streamStatusAt = msg.timestamp || Date.now();
  const normalizedStatus = typeof normalizeLiveSessionStatus === 'function'
    ? normalizeLiveSessionStatus(status)
    : String(status || '').toLowerCase();
  const serverReady = !!(root && root._ctmState && root._ctmState._serverReady);
  if (!SessionPhase.hasOutstandingRestoreRoute(s)
      && (normalizedStatus === 'running' || (serverReady && normalizedStatus && normalizedStatus !== 'resuming'))) {
    _clearStreamRestoreState(s, root);
  }
  if (normalizedStatus && normalizedStatus !== 'running') {
    if (root && typeof root._ctmScheduleCodexTransientStatusReconcile === 'function') {
      root._ctmScheduleCodexTransientStatusReconcile(ctmId, 'stream-status:' + normalizedStatus);
    }
  }
  const afterEffectiveStatus = typeof getSessionStatus === 'function'
    ? getSessionStatus(s).cls
    : '';
  const effectiveChanged = !!(beforeEffectiveStatus && afterEffectiveStatus && beforeEffectiveStatus !== afterEffectiveStatus);
  const statusChanged = changed || effectiveChanged;
  if (statusChanged) {
    const reconciler = owner ? owner.reconciler : null;
    if (reconciler) reconciler.ingest(msg);
    else { _refreshConversationLatestPromptForSession(ctmId); if (typeof scheduleStandupRefresh === 'function') scheduleStandupRefresh(); }
  }
  return statusChanged;
}

function _renderStreamStatusChrome(statusAffectsOrder) {
  if (typeof renderSessionStatusChrome === 'function') {
    renderSessionStatusChrome({ statusAffectsOrder });
    return;
  }
  if (statusAffectsOrder && typeof renderSessionList === 'function') {
    renderSessionList();
    if (typeof renderTabs === 'function') renderTabs();
  } else if (typeof refreshSessionStatusTags === 'function') {
    refreshSessionStatusTags();
    if (typeof renderTabs === 'function') renderTabs();
  } else if (typeof renderSessionList === 'function') {
    renderSessionList(true);
    if (typeof renderTabs === 'function') renderTabs();
  }
}

function queueStreamStatusRender(owner = null) {
  if (!owner && typeof module === 'undefined') owner = _getRootStreamStatusRuntime()?.capture();
  if (typeof module === 'undefined' && (!owner || !owner.isCurrent())) return;
  const isCurrent = owner ? owner.isCurrent : () => true;
  if (!isCurrent()) return;
  if (owner ? owner.renderTimer !== null : _streamStatusRenderTimer !== null) return;
  const timer = setTimeout(() => {
    if (owner) owner.renderTimer = null;
    else _streamStatusRenderTimer = null;
    if (!isCurrent()) return;
    const statusAffectsOrder = typeof isActiveSortByActivity === 'function' && isActiveSortByActivity();
    if (typeof window !== 'undefined' && window.CTM_STREAM_STATUS_PATCH_V2 === false) {
      _renderStreamStatusChrome(statusAffectsOrder);
      return;
    }
    const reconciler = owner ? owner.reconciler : _streamStatusReconciler;
    const qos = owner ? owner.qos : _streamStatusQos;
    if (!reconciler || !qos) {
      _renderStreamStatusChrome(statusAffectsOrder);
      return;
    }
    const schedule = (key, priority, work) => owner
      ? owner.schedule(key, priority, work)
      : qos.schedule(key, priority, work);
    schedule('stream-status-visible', 'visible', (budget) => {
      if (!isCurrent() || budget.aborted()) return null;
      return reconciler.flushVisibleSlice((sessionId) => {
        if (!isCurrent()) return;
        if (typeof refreshSessionStatusTags === 'function') {
          refreshSessionStatusTags({ sessionId, suppressFullRender: true, allowGroupedClassUpdate: true });
        }
        if (typeof refreshSessionTabStatusClasses === 'function') refreshSessionTabStatusClasses(sessionId);
        if (_streamState.activeView.get(sessionId) === 'conversation') {
          _refreshConversationLatestPromptForSession(sessionId);
        }
      }, budget);
    });
    if (isCurrent() && reconciler.takeHiddenDirty() && typeof scheduleStandupRefresh === 'function') {
      schedule('stream-status-hidden', 'background', () => isCurrent() ? scheduleStandupRefresh() : null);
    }
    if (isCurrent() && statusAffectsOrder && reconciler.takeOrderDirty()) {
      schedule('stream-status-order', 'background', () => {
        if (isCurrent() && typeof scheduleStatusSensitiveSessionListRender === 'function') scheduleStatusSensitiveSessionListRender();
      });
    }
  }, 50);
  if (owner) owner.renderTimer = timer;
  else _streamStatusRenderTimer = timer;
}

// The AbortController
// timeout below only exists when AbortController is available — the caller's await could
// still block indefinitely without it. This races the (possibly still-running) in-flight
// promise against an unconditional timer resolving `false`, so a caller awaiting the
// return value can never be blocked past timeoutMs even when AbortController is absent.
// The underlying captured-owner fetch can continue only for its lease/socket owner —
// this only bounds what THIS caller awaits.
// window.CTM_BOOT_GATE_BOUNDS === false disables this deadline only (pre-existing
// AbortController-conditional timeout is unaffected).
function _boundedStreamStatusResult(promise, opts) {
  if (typeof window !== 'undefined' && window.CTM_BOOT_GATE_BOUNDS === false) return promise;
  const timeoutMs = Math.max(0, Number(opts && opts.timeoutMs) || 3000); let timer = null; // cleared once the race settles
  return Promise.race([
    promise,
    new Promise((resolve) => { timer = setTimeout(() => resolve(false), timeoutMs); }),
  ]).finally(() => clearTimeout(timer));
}

function refreshStreamStatuses(opts = {}) {
  const ownerRuntime = _getRootStreamStatusRuntime();
  if (!ownerRuntime) return false;
  return ownerRuntime.refreshBounded(opts, _boundedStreamStatusResult);
}

const _streamStatusPollTimer = setInterval(() => {
  refreshStreamStatuses({ render: true });
}, 60000);
if (_streamStatusPollTimer && typeof _streamStatusPollTimer.unref === 'function') {
  _streamStatusPollTimer.unref();
}

// --- View Toggle ---

function _buildViewToggleEl(sessionId) {
  const toggle = document.createElement('div');
  toggle.className = 'stream-view-toggle';
  toggle.setAttribute('role', 'tablist');
  toggle.setAttribute('aria-label', 'Session view');

  const termBtn = document.createElement('button');
  termBtn.type = 'button';
  termBtn.className = 'stream-view-btn toggle-terminal';
  termBtn.dataset.view = 'terminal';
  termBtn.dataset.sessionId = sessionId; const viewChord = CtmClientPlatform.chordLabel('Mod+Shift+V');
  termBtn.title = `Show terminal output (${viewChord})`;
  termBtn.setAttribute('aria-label', 'Show terminal output');
  termBtn.id = 'session-view-tab-terminal-' + sessionId;
  termBtn.setAttribute('role', 'tab');
  termBtn.setAttribute('aria-controls', 'session-view-terminal-' + sessionId);
  termBtn.innerHTML = '<span class="stream-view-icon" aria-hidden="true">$</span><span class="stream-view-label">CLI</span>';

  const convBtn = document.createElement('button');
  convBtn.type = 'button';
  convBtn.className = 'stream-view-btn toggle-conversation';
  convBtn.dataset.view = 'conversation';
  convBtn.dataset.sessionId = sessionId;
  convBtn.title = `Show structured conversation (${viewChord})`;
  convBtn.setAttribute('aria-label', 'Show structured conversation');
  convBtn.id = 'session-view-tab-conversation-' + sessionId;
  convBtn.setAttribute('role', 'tab');
  convBtn.setAttribute('aria-controls', 'session-view-conversation-' + sessionId);
  convBtn.innerHTML = '<span class="stream-view-icon" aria-hidden="true">C</span><span class="stream-view-label">Conv</span>';

  termBtn.onclick = () => { setSessionView(sessionId, 'terminal'); };
  convBtn.onclick = () => { setSessionView(sessionId, 'conversation', { focus: true }); };

  const surfaceIds = _sessionSurfaceIds(sessionId);
  if (surfaceIds.includes('cli')) { if (typeof terminalAppendCopyReplyButton === 'function') terminalAppendCopyReplyButton(toggle, sessionId); toggle.appendChild(termBtn); }
  if (surfaceIds.includes('conv')) toggle.appendChild(convBtn);
  toggle.addEventListener('keydown', (event) => {
    const tabs = Array.from(toggle.querySelectorAll('[role="tab"]'));
    if (!tabs.length) return;
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      const focused = tabs.includes(document.activeElement) ? document.activeElement : tabs[0];
      setSessionView(sessionId, focused.dataset.view, { focus: focused.dataset.view === 'conversation' });
      return;
    }
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight' && event.key !== 'Home' && event.key !== 'End') return;
    event.preventDefault();
    const current = Math.max(0, tabs.indexOf(document.activeElement));
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? tabs.length - 1
      : (current + (event.key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length;
    tabs[next].focus();
  });
  _setViewButtonState([convBtn, termBtn], _streamState.activeView.get(sessionId) || getPreferredSessionView(sessionId));
  return toggle;
}

function createViewToggle(sessionId) {
  const controls = document.createElement('div');
  controls.className = 'stream-view-controls';
  if (_sessionSurfaceIds(sessionId).length > 1) controls.appendChild(_buildViewToggleEl(sessionId));
  controls.appendChild(_buildExportMenu(sessionId));
  return controls;
}

// Reconcile the Term/Conv toggle's presence after the agent type resolves. A
// freshly-restored session can be classified as 'shell' before its agentType is
// known, so createViewToggle skips the toggle and nothing rebuilds the toolbar —
// leaving a Claude/Codex session permanently without Term/Conv. Add the toggle in
// place (before the ⋯ menu) once the session is known to have a conversation
// view; drop a stale one otherwise. Located via the toolbar's data-session-id so
// it works whether the toolbar is in its pane or merged onto the tab strip.
function syncSessionViewToggle(sessionId) {
  if (typeof document === 'undefined' || !sessionId) return;
  const esc = (typeof window !== 'undefined' && window.CSS && CSS.escape) ? CSS.escape(sessionId) : sessionId;
  const toolbar = document.querySelector(`.session-toolbar[data-session-id="${esc}"]`);
  const controls = toolbar ? toolbar.querySelector('.stream-view-controls') : null;
  if (!controls) return;
  const wantToggle = _sessionSurfaceIds(sessionId).length > 1;
  const existing = controls.querySelector('.stream-view-toggle');
  if (wantToggle && !existing) {
    const exportMenu = controls.querySelector('.stream-export-menu');
    controls.insertBefore(_buildViewToggleEl(sessionId), exportMenu || null);
    _syncViewToggle(sessionId);
  } else if (!wantToggle && existing) {
    existing.remove();
  }
}
if (typeof window !== 'undefined') window.syncSessionViewToggle = syncSessionViewToggle;

function _setViewButtonState(buttons, view) {
  buttons.forEach((btn) => {
    const active = btn.dataset.view === view;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-selected', active ? 'true' : 'false');
    btn.setAttribute('aria-pressed', active ? 'true' : 'false');
    btn.tabIndex = active ? 0 : -1;
  });
}

function cycleSessionView(sessionId, direction) {
  const views = _sessionSurfaceIds(sessionId).map(_viewModeForSurface);
  const current = _streamState.activeView.get(sessionId) || views[0];
  const index = Math.max(0, views.indexOf(current)); const nextView = views[(index + (direction < 0 ? -1 : 1) + views.length) % views.length];
  return setSessionView(sessionId, nextView, { focus: nextView === 'conversation' });
}
if (typeof window !== 'undefined') window.cycleSessionView = cycleSessionView;

function _syncViewToggle(sessionId) {
  const view = _streamState.activeView.get(sessionId) || getPreferredSessionView(sessionId);
  // Select by data-session-id globally rather than scoping to the session's
  // .term-container: in the merged-row layout the toggle is relocated out of
  // the container into #tabbar-session-controls, so a container-scoped query
  // finds zero buttons and the active highlight never updates. Each button
  // carries data-session-id, so this matches it wherever it lives (container,
  // merged tab-strip slot, or a split pane).
  const buttons = document.querySelectorAll(`.stream-view-btn[data-view][data-session-id="${CSS.escape(sessionId)}"]`);
  _setViewButtonState(buttons, view);
}

/**
 * Build a single kebab menu containing Review actions (Transcript / Code Review)
 * and Export actions (Markdown / JSON / HTML). Reduces sub-toolbar chrome by
 * collapsing two separate triggers into one. Trigger label is "⋯".
 */
function _buildExportMenu(sessionId) {
  const container = document.createElement('div');
  container.className = 'stream-export-menu';

  const trigger = document.createElement('button');
  trigger.type = 'button';
  trigger.className = 'stream-export-trigger';
  trigger.title = 'Session actions';
  trigger.setAttribute('aria-label', 'Session actions');
  trigger.setAttribute('aria-haspopup', 'menu');
  trigger.setAttribute('aria-expanded', 'false');
  const triggerIcon = document.createElement('span');
  triggerIcon.className = 'stream-export-icon';
  triggerIcon.setAttribute('aria-hidden', 'true');
  triggerIcon.textContent = '⋯';
  trigger.appendChild(triggerIcon);

  const menu = document.createElement('div');
  menu.className = 'stream-export-menu-items';
  menu.setAttribute('role', 'menu');

  // The dropdown is position:fixed (viewport-relative) so it escapes the
  // #tabbar { overflow:hidden } clip when the controls are merged onto the tab
  // strip. Anchor it under the trigger, right-aligned, clamped to the viewport.
  const positionMenu = () => {
    const rect = trigger.getBoundingClientRect();
    const margin = 8;
    menu.style.visibility = 'hidden';
    menu.style.top = '0px';
    menu.style.left = '0px';
    const w = menu.offsetWidth || 168;
    const h = menu.offsetHeight || 0;
    const left = Math.max(margin, Math.min(rect.right - w, window.innerWidth - w - margin));
    let top = rect.bottom + 4;
    if (top + h > window.innerHeight - margin) {
      top = Math.max(margin, window.innerHeight - h - margin);
    }
    menu.style.left = left + 'px';
    menu.style.top = top + 'px';
    menu.style.visibility = '';
  };

  let reposition = null;
  const closeMenu = () => {
    container.classList.remove('open');
    trigger.setAttribute('aria-expanded', 'false');
    if (reposition) {
      window.removeEventListener('scroll', reposition, true);
      window.removeEventListener('resize', reposition);
      reposition = null;
    }
  };

  const addSection = (label) => {
    const h = document.createElement('div');
    h.className = 'stream-export-section';
    h.textContent = label;
    menu.appendChild(h);
  };
  const addDivider = () => {
    const d = document.createElement('div');
    d.className = 'stream-export-divider';
    menu.appendChild(d);
  };
  const addItem = (label, onClick) => {
    const item = document.createElement('button');
    item.type = 'button';
    item.className = 'stream-export-item';
    item.setAttribute('role', 'menuitem');
    item.textContent = label;
    item.onclick = (e) => {
      e.stopPropagation();
      closeMenu();
      onClick();
    };
    menu.appendChild(item);
    return item;
  };

  const scrollbackItems = [];
  // Retained viewport/history display limits are independent of terminal activation transport.
  // ceiling (min(CODEX_ROLLOUT_HISTORY_REFLOW_MAX_LINES, max(normal cap, requested)) —
  // server.js's CODEX_ROLLOUT_HISTORY_REFLOW_MAX_LINES, default 5000). A transcript-projected
  // (codex/claude row-history) session never restores more than this many rendered lines no
  // matter what the menu's row value says; older content is only reachable in the Conversation
  // tab. Native (archive/mirror-backed) sessions have no such ceiling — restore truly serves
  // the requested row count.
  const TRANSCRIPT_HISTORY_LINE_CAP = 5000;
  const formatScrollbackLabel = (rows) => {
    if (rows === 0) return 'Viewport only';
    const base = `${rows} rows`;
    if (rows <= TRANSCRIPT_HISTORY_LINE_CAP) return base;
    const hint = (typeof window !== 'undefined' && typeof window._ctmSessionHistorySourceHint === 'function')
      ? window._ctmSessionHistorySourceHint(sessionId)
      : 'native';
    if (hint !== 'rows') return base;
    return `${base} (transcript: ${TRANSCRIPT_HISTORY_LINE_CAP} + Conversation tab)`;
  };
  const currentScrollbackRows = () => {
    if (typeof window !== 'undefined' && typeof window._ctmGetSessionSnapshotScrollbackRows === 'function') {
      return window._ctmGetSessionSnapshotScrollbackRows(sessionId);
    }
    if (typeof window !== 'undefined' && Number.isFinite(window._ctmDefaultSnapshotScrollbackRows)) {
      return window._ctmDefaultSnapshotScrollbackRows;
    }
    return 10000;
  };
  const refreshScrollbackLabels = () => {
    const current = currentScrollbackRows();
    for (const { item, rows } of scrollbackItems) {
      item.textContent = `${rows === current ? '✓ ' : ''}${formatScrollbackLabel(rows)}`;
    }
  };

  addSection('Session');
  addItem('📋 Copy command', () => {
    const sess = (typeof state !== 'undefined' && state.sessions) ? state.sessions.get(sessionId) : null;
    const cwd = (sess && ((sess.meta && sess.meta.cwd) || sess.cwd)) || '';
    if (typeof window.copySessionCommand === 'function') window.copySessionCommand(sessionId, cwd);
  });
  addItem('⬚ Split right', () => { if (typeof window.splitFocusedPane === 'function') window.splitFocusedPane('h'); });
  addItem('⬚ Split down', () => { if (typeof window.splitFocusedPane === 'function') window.splitFocusedPane('v'); }); // The old pairing menu item is gone — the file is line-frozen, so this line keeps its count
  addDivider();

  addSection('Review');
  addItem('📝 Transcript', () => {
    const caps = (typeof window !== 'undefined' && typeof window._ctmAgentCapsForSession === 'function')
      ? window._ctmAgentCapsForSession(sessionId)
      : null;
    if (caps && caps.structuredTranscript === false && caps.historySurface !== 'terminal') { // A shell-session reviews its terminal output
      if (typeof window.toast === 'function') window.toast('Transcript review is not available for this provider yet');
      return;
    }
    if (typeof window.openSessionReview === 'function') window.openSessionReview(sessionId);
  });
  addItem('🔀 Code Review', () => {
    const caps = (typeof window !== 'undefined' && typeof window._ctmAgentCapsForSession === 'function')
      ? window._ctmAgentCapsForSession(sessionId)
      : null;
    if (caps && caps.review === false) {
      if (typeof window.toast === 'function') window.toast('Code review is not available for this provider yet');
      return;
    }
    const sess = (typeof state !== 'undefined' && state.sessions) ? state.sessions.get(sessionId) : null;
    const cwd = sess && sess.meta && sess.meta.cwd ? sess.meta.cwd : '';
    if (typeof CR !== 'undefined' && CR.openReview) CR.openReview(sessionId, cwd);
  });

  addDivider();
  addSection('Terminal restore');
  const scrollbackOptions = (typeof window !== 'undefined' && Array.isArray(window._ctmSnapshotScrollbackRowOptions))
    ? window._ctmSnapshotScrollbackRowOptions
    : [0, 100, 300, 1000, 2000, 10000];
  for (const rows of scrollbackOptions) {
    const normalizedRows = Number(rows) || 0;
    const item = addItem('', () => {
      if (typeof window !== 'undefined' && typeof window._ctmSetSessionSnapshotScrollbackRows === 'function') {
        window._ctmSetSessionSnapshotScrollbackRows(sessionId, normalizedRows);
        if (typeof window.toast === 'function') {
          window.toast(`Terminal restore history: ${formatScrollbackLabel(normalizedRows)}`, { type: 'info', duration: 2000 });
        }
      }
      refreshScrollbackLabels();
    });
    scrollbackItems.push({ item, rows: normalizedRows });
  }
  refreshScrollbackLabels();

  addItem('💬 Show final answer', () => {
    if (typeof window !== 'undefined' && typeof window.openFinalAnswerInConversation === 'function') {
      window.openFinalAnswerInConversation(sessionId);
    }
  });

  addDivider();
  addSection('Export');
  const formats = [
    { label: 'Markdown (.md)', format: 'markdown' },
    { label: 'JSON (.json)', format: 'json' },
    { label: 'HTML (.html)', format: 'html' },
  ];
  for (const f of formats) {
    addItem(f.label, () => {
      const a = document.createElement('a');
      a.href = `/api/session/export?id=${encodeURIComponent(sessionId)}&format=${f.format}`;
      a.download = '';
      document.body.appendChild(a);
      a.click();
      setTimeout(() => { try { a.remove(); } catch { /* expected: the temporary download node may already be detached */ } }, 100);
    });
  }

  trigger.onclick = (e) => {
    e.stopPropagation();
    const open = !container.classList.contains('open');
    container.classList.toggle('open', open);
    trigger.setAttribute('aria-expanded', open ? 'true' : 'false');
    if (open) {
      positionMenu();
      reposition = () => { if (container.classList.contains('open')) positionMenu(); };
      window.addEventListener('scroll', reposition, true);
      window.addEventListener('resize', reposition);
    } else {
      closeMenu();
    }
  };
  document.addEventListener('click', closeMenu);

  container.appendChild(trigger);
  container.appendChild(menu);
  return container;
}

// The session row's machine display name (the machine chip's own facts), used as the
// toast's `<machine>` when the refusal carries no `machineName`. '' lets the helper fall back.
function _surfaceSaveMachineName(sessionId) {
  const session = _agentSessionRecord(sessionId);
  const meta = session && session.meta;
  return String((meta && (meta.machineName || meta.machine_name)) || (session && session.machineName) || '').trim();
}

function setSessionView(sessionId, view, opts) {
  opts = opts || {};
  view = _resolveSessionView(sessionId, view);
  if (view !== 'conversation') _clearConversationBlankBeacon(sessionId);
  if (view !== 'conversation') _resetConversationTransientRetry(sessionId);
  if (opts.remember !== false) {
    _streamState.navigationView = view;
    const surface = _surfaceForViewMode(view);
    const session = _agentSessionRecord(sessionId);
    if (session) {
      session.surfacePreference = surface;
      session.surface_preference = surface;
      if (session.meta) {
        session.meta.surfacePreference = surface;
        session.meta.surface_preference = surface;
      }
    }
    const message = { type: 'session-surface-preference', id: sessionId, surface, source: opts.source || 'user' };
    // Route the save through the
    // quiet-retry policy when the helper is loaded; otherwise keep the bare send.
    const surfaceSaveRetry = typeof window !== 'undefined' ? window.CtmSurfaceSaveRetry : null;
    if (surfaceSaveRetry && typeof surfaceSaveRetry.request === 'function') surfaceSaveRetry.request(message, _surfaceSaveMachineName(sessionId));
    else if (typeof send === 'function') send(message);
    else if (typeof window !== 'undefined' && typeof window.send === 'function') window.send(message);
    if (typeof window !== 'undefined' && typeof window._ctmWriteSessionHash === 'function') {
      window._ctmWriteSessionHash(sessionId);
    }
  }
  _streamState.activeView.set(sessionId, view);
  // Leaving the terminal surface hides the park/wake overlay so it never covers the
  // Conversation surface; returning to the terminal restores it if the session is parked.
  if (typeof window !== 'undefined' && typeof window._ctmReconcileSessionLifecycleForView === 'function') {
    window._ctmReconcileSessionLifecycleForView(sessionId);
  }
  _syncViewToggle(sessionId);
  // The conversation view lives inside the term-container alongside the xterm element.
  // Toggle visibility of xterm vs conversation-view, keeping the container visible.
  const container = document.querySelector(`.term-container[data-session-id="${CSS.escape(sessionId)}"]`);
  if (!container) return;
  const xtermEl = container.querySelector('.xterm');
  const convView = container.querySelector('.conversation-view'); if (convView && window.CTMConvComposer) window.CTMConvComposer.mountForSession(sessionId, container, convView);
  if (xtermEl) {
    xtermEl.id = 'session-view-terminal-' + sessionId;
    xtermEl.setAttribute('role', 'tabpanel');
    xtermEl.setAttribute('aria-labelledby', 'session-view-tab-terminal-' + sessionId);
  }
  if (view === 'conversation') {
    if (xtermEl) xtermEl.style.display = 'none';
    if (convView) setConversationSurfaceVisible(sessionId, convView, true, {
      force: !!opts.force,
      prime: false,
    }); if (window.CTMConvComposer) { window.CTMConvComposer.setVisible(sessionId, true, { focus: opts.focus === true }); window.CTMConvComposer.sync(sessionId); }
    if (typeof window._ctmUpdateTerminalCurrentPromptChip === 'function') window._ctmUpdateTerminalCurrentPromptChip(sessionId);
    if (typeof window._ctmUpdateCodexTerminalAffordance === 'function') {
      window._ctmUpdateCodexTerminalAffordance(sessionId, 'conversation-view');
    }
    if (window._ws) subscribeToStream(window._ws, sessionId);
    _getRootStreamStatusRuntime()?.refreshConversationPrompt(sessionId, container);
    // Prime immediately from the durable message API. The fetch bypasses the
    // browser HTTP cache, while the backend cache remains warm; the live stream
    // supplies hot tail updates without forcing a heavy provider-log reparse.
    if (convView && !_streamState._pendingConversationPages.has(sessionId)) {
      _primeConversationView(sessionId, convView, { force: !!opts.force });
    }
  } else {
    if (xtermEl) xtermEl.style.display = '';
    if (convView) setConversationSurfaceVisible(sessionId, convView, false); if (window.CTMConvComposer) window.CTMConvComposer.setVisible(sessionId, false);
    if (typeof window._ctmUpdateTerminalCurrentPromptChip === 'function') window._ctmUpdateTerminalCurrentPromptChip(sessionId);
    if (typeof window._ctmUpdateCodexTerminalAffordance === 'function') {
      window._ctmUpdateCodexTerminalAffordance(sessionId, 'terminal-view');
    }
    if (!opts.skipTerminalRestore &&
        typeof window !== 'undefined' &&
        typeof window._ctmEnsureTerminalRestoreForVisibleView === 'function') {
      window._ctmEnsureTerminalRestoreForVisibleView(sessionId, { reason: 'switch-to-terminal-view' });
    }
    if (window._ws) unsubscribeFromStream(window._ws, sessionId);
  }
  return view;
}

function onSessionSurfacePreference(msg) {
  const sessionId = String(msg?.id || '').trim();
  if (!sessionId) return false;
  // Let the quiet-retry policy own the
  // refusal — it either re-sends quietly ('retrying') or shows the one lasting toast ('toasted').
  const surfaceSaveRetry = typeof window !== 'undefined' ? window.CtmSurfaceSaveRetry : null;
  if (surfaceSaveRetry && typeof surfaceSaveRetry.onReply === 'function') {
    const disposition = surfaceSaveRetry.onReply(msg);
    if (disposition === 'retrying' || disposition === 'toasted') return false;
  }
  if (msg.ok === false) {
    if (typeof toast === 'function') toast(msg.code === 'unsupported_session_surface'
      ? 'That surface is not available for this session.'
      : 'Could not save the session surface.', {
        type: 'warning',
        key: 'surface-pref:' + sessionId,
        rateLimitMs: 30000,
      });
    return false;
  }
  const session = _agentSessionRecord(sessionId);
  if (session) {
    session.surfacePreference = msg.surface;
    session.surface_preference = msg.surface;
    if (session.meta) {
      session.meta.surfacePreference = msg.surface;
      session.meta.surface_preference = msg.surface;
    }
  }
  if (session?.meta?.type === 'memda' && window.MemdaSession
      && typeof window.MemdaSession.setSurfacePreference === 'function') {
    window.MemdaSession.setSurfacePreference(sessionId, msg.surface);
    return true;
  }
  if (typeof state !== 'undefined' && state.activeTab === sessionId) {
    applySessionSurfacePreference(sessionId, { source: 'server' });
  }
  return true;
}

/**
 * Fallback: fetch messages via HTTP API when the session stream has no events.
 * This handles cases where the session stream hasn't linked the session yet
 * (e.g., server just restarted, _claudeSessionId not yet detected).
 */
function _recordRenderSpan(name, startedAt, metadata) {
  try {
    if (window.ClientHealth && typeof window.ClientHealth.recordRenderSpan === 'function') {
      window.ClientHealth.recordRenderSpan(name, startedAt, metadata || {});
    }
  } catch (_) {}
}

function _conversationViewIsVisible(sessionId, container) {
  const view = _streamState.activeView.get(sessionId);
  return (view == null || view === 'conversation')
    && !!container
    && container.isConnected !== false
    && container.hidden !== true
    && !(typeof document !== 'undefined' && (
      document.hidden === true
      || (document.visibilityState && document.visibilityState !== 'visible')
    ))
    && container.style?.display !== 'none';
}

function _getRenderCoordinator(sessionId, container) {
  let coordinator = _streamState._renderCoordinators.get(sessionId);
  if (coordinator) {
    if (coordinator.container !== container) {
      coordinator.container = container;
      coordinator.invalidate();
    }
    return coordinator;
  }
  const RenderCoordinator = window.CTMRenderCoordinator && window.CTMRenderCoordinator.RenderCoordinator;
  if (!RenderCoordinator) return null;
  coordinator = new RenderCoordinator({
    sessionId,
    isVisible: () => _conversationViewIsVisible(sessionId, coordinator.container),
    onSpan: _recordRenderSpan,
    beforeCommit: ({ coordinator: activeCoordinator }) => {
      const activeContainer = coordinator.container;
      const startedAt = performance.now();
      const following = _conversationScrollNearBottom(activeContainer);
      const anchor = following ? null : _captureConversationScrollAnchor(activeContainer, activeCoordinator.anchorNode);
      _recordRenderSpan('render.anchor_capture', startedAt, { following });
      return { following, anchor };
    },
    commit: (record, context) => {
      const activeContainer = context.coordinator.container;
      const target = _ensureConversationWindowStructure(activeContainer).turnList || activeContainer;
      _commitReviewStreamEvent(sessionId, target, record.event, context.coordinator);
    },
    afterCommit: ({ phase, coordinator: activeCoordinator }) => {
      const activeContainer = activeCoordinator.container;
      const startedAt = performance.now();
      if (phase?.following) activeContainer.scrollTop = activeContainer.scrollHeight;
      else if (phase?.anchor) _restoreConversationScrollAnchor(activeContainer, phase.anchor);
      activeCoordinator.anchorNode = phase?.anchor?.element || _firstConversationScrollAnchor(activeContainer);
      _recordRenderSpan('render.anchor_restore', startedAt, { following: !!phase?.following });
      if (_isPromptTurnContainer(activeContainer)) _refreshLatestPromptTurnStatus(sessionId, activeContainer);
      _scheduleConversationPromptJumpUpdate(sessionId, activeContainer);
    },
  });
  coordinator.container = container;
  coordinator.reindexContainer(container);
  _streamState._renderCoordinators.set(sessionId, coordinator);
  _conversationController(sessionId, container)?.setCoordinator(coordinator);
  return coordinator;
}

// A live stream event as the timeline store's LiveRow: { turnId, stableKey, kind, provenance, text,
// positionKey, createdAtMs, model }. Tool activity and empty rows are not conversation rows.
function _liveRowFromStreamEvent(msg) {
  if (!msg || MR.isToolActivityEvent(msg)) return null;
  const data = msg.data && typeof msg.data === 'object' ? msg.data : {};
  const type = String(data.type || msg.role || msg.eventType || msg.type || '').toLowerCase();
  const rawText = String(data.text ?? msg.text ?? '');
  let kind = String(msg.kind || data.kind || '');
  let provenance = String(msg.provenance || data.provenance || '');
  let text = rawText;
  if (!kind) {
    if (type === 'user') {
      // The server stamps data.kind/provenance on every live user row.
      // A row without one is a producer bug: show it as a notice, never as the human's prompt.
      text = rawText.trim();
      kind = 'context_note';
      provenance = 'harness_context';
    } else if (type === 'assistant') kind = 'assistant_final';
    else if (type === 'summary') kind = 'context_note';
    else return null;
  }
  if (!String(text).trim() && kind !== 'reasoning_hidden') return null;
  const stableKey = String(msg.id || msg.messageId || msg.ids?.messageId || data.ids?.messageId || data.id || '')
    || `live:${_ctmStreamViewStringHash(`${type}:${text}`)}:${_conversationEventTimestampMs(msg)}`;
  return {
    turnId: String(msg.turnId || data.turnId || ''),
    stableKey,
    kind,
    provenance,
    text,
    positionKey: String(msg.positionKey || msg.orderKey || data.orderKey || ''),
    createdAtMs: _conversationEventTimestampMs(msg) || Date.now(),
    model: String(data.model || ''),
  };
}

// A live row on the Conv tab enters the timeline store (folded by turnId) and the changed
// turn is re-projected through the window projection; nothing is appended to the DOM-latest turn.
function _applyConversationLiveEvent(sessionId, container, msg) {
  const parentUuid = msg.data?.parentUuid;
  let seen = _streamState._parentUuidSeen.get(sessionId);
  if (!seen) {
    seen = _createBoundedSeenSet(STREAM_SEEN_SET_LIMIT);
    _streamState._parentUuidSeen.set(sessionId, seen);
  }
  _syncPromptNavFromStreamEvent(sessionId, msg);
  const row = _liveRowFromStreamEvent(msg);
  if (!row) {
    _markConversationEventSeen(sessionId, msg);
    return null;
  }
  const controller = _conversationController(sessionId, container);
  if (!controller) return null;
  // A row whose id the store already holds is a re-delivery (streaming text grows in place);
  // any other row that history already delivered is a duplicate.
  if (!controller.store.turnIdForKey(row.stableKey) && _conversationEventAlreadySeen(sessionId, msg)) {
    if (parentUuid) seen.add(parentUuid);
    return null;
  }
  // The viewport as the user sees it BEFORE this row lands owns the projection's scroll decision.
  const viewport = _syncConversationControllerAnchor(controller, container);
  const delivery = controller.deliverLive(row, { projectionAnchor: viewport });
  if (parentUuid) seen.add(parentUuid);
  _markConversationEventSeen(sessionId, msg);
  return delivery;
}

// Review's string path keeps the coordinator append; the Conv tab goes through the store.
function _applyStreamEvent(sessionId, container, msg, eventOptions = {}) {
  if (container?.classList?.contains?.('conversation-view')) {
    _applyConversationLiveEvent(sessionId, container, msg);
    return;
  }
  const renderTarget = container;
  const coordinator = _getRenderCoordinator(sessionId, container);
  if (!coordinator) {
    _applyStreamEventWithoutCoordinator(sessionId, renderTarget, msg, container, null);
    return;
  }
  coordinator.setVisible(_conversationViewIsVisible(sessionId, container));
  coordinator.update(msg);
}

// The coordinator script is part of index.html. Keep a minimal compatibility
// path for standalone embeds/tests that load stream-view.js on its own rather
// than silently dropping live transcript events.
function _applyStreamEventWithoutCoordinator(
  sessionId,
  container,
  msg,
  scrollContainer = container,
  capturedViewport = null,
) {
  const startedAt = performance.now();
  const following = capturedViewport
    ? capturedViewport.followBottom !== false
    : _conversationScrollNearBottom(scrollContainer);
  const anchor = following ? null : (capturedViewport || _captureConversationScrollAnchor(scrollContainer));
  const coordinator = {
    findNode(identity) {
      const byId = _conversationRowByMessageId(container, { id: identity.messageId });
      if (byId) return byId;
      if (!identity.parentUuid || typeof container.querySelector !== 'function') return null;
      try { return container.querySelector(`[data-parent-uuid="${CSS.escape(identity.parentUuid)}"]`); } catch { return null; }
    },
    unindexNode() {},
    unindexSubtree() {},
    indexSubtree() {},
    trackRenderedTurn() {},
  };
  _commitReviewStreamEvent(sessionId, container, msg, coordinator);
  if (following) scrollContainer.scrollTop = scrollContainer.scrollHeight;
  else if (anchor) _restoreConversationScrollAnchor(scrollContainer, anchor);
  if (_isPromptTurnContainer(container)) _refreshLatestPromptTurnStatus(sessionId, container);
  _scheduleConversationPromptJumpUpdate(sessionId, scrollContainer);
  _recordRenderSpan('render.event_apply', startedAt, { compatibility: true });
}

// Review's live tail. The Review page renders its history as strings and has no timeline store,
// so a live event appends ONE card to the page (a prompt opens a new turn card, anything else goes
// into the page's newest turn). The Conversation tab never comes through here: its live rows are
// folded into the store by turnId (_applyConversationLiveEvent) and re-project their own turn.
function _conversationEventRecord(evt) {
  if (!evt || typeof evt !== 'object') return evt || {};
  if (!evt.data || typeof evt.data !== 'object') return evt;
  return _conversationProjectionRecord(evt);
}

function _reviewTurnState(turnEl) {
  if (!turnEl) return null;
  if (turnEl._turnState) return turnEl._turnState;
  const key = String((turnEl.dataset && turnEl.dataset.turnKey) || '');
  const type = turnEl.classList && turnEl.classList.contains('setup-turn') ? 'setup' : 'turn';
  turnEl._turnState = MR.emptyTurn(key, type);
  return turnEl._turnState;
}

// Best-effort ctx for a Review live append: the newest prompt card already on the page is
// "latest", and the session's live status decides whether it reads Running.
function _defaultTurnCtx(container, sessionId) {
  const latest = _latestConversationTurnNode(container);
  const latestKey = latest && latest.dataset ? String(latest.dataset.turnKey || '') : '';
  return {
    runtimeLive: _conversationSessionIsRunning(sessionId),
    latestTurnId: latestKey.indexOf('turn:') === 0 ? latestKey.slice(5) : null,
    importState: _conversationImportState(container),
    sessionId: String(sessionId || container?.dataset?.sessionId || ''),
  };
}

// A streaming assistant row can be rendered once as a stale-cache PARTIAL (no parentUuid, so no
// data-parent-uuid) and then again as the live FINAL. Their text differs, so neither the id match
// nor the exact-fingerprint dedup catches it. When the newest assistant row is a long PREFIX of
// (or equal to) the incoming text they are the same streamed turn: keep the longer copy in its
// slot instead of stacking a duplicate.
const _STREAM_PREFIX_DEDUP_MIN = 200;
function _reviewSupersedeStreamingPrefix(body, newEl, newText) {
  if (!body || !newEl || !newEl.classList
      || !newEl.classList.contains('assistant') || newEl.classList.contains('tool-only')) return null;
  const prev = body.lastElementChild;
  if (!prev || !prev.classList || !prev.classList.contains('review-msg')
      || !prev.classList.contains('assistant') || prev.classList.contains('tool-only')) return null;
  const a = typeof prev._convRawText === 'string' ? prev._convRawText : '';
  const b = String(newText || '');
  if (a.length < _STREAM_PREFIX_DEDUP_MIN || b.length < _STREAM_PREFIX_DEDUP_MIN) return null;
  const shorter = a.length <= b.length ? a : b;
  const longer = a.length <= b.length ? b : a;
  if (!longer.startsWith(shorter)) return null; // not the same streamed turn — keep both
  const keep = b.length >= a.length ? newEl : prev;
  if (keep === newEl) prev.replaceWith(newEl); // newEl takes the partial's slot
  keep._convRawText = longer;
  return keep;
}

function _appendReviewLiveEvent(container, evt, ctx) {
  const sessionId = ctx.sessionId;
  const record = _conversationEventRecord(evt);
  if (MR.isConversationPromptEvent(evt)) {
    _collapsePromptTurns(container);
    // A human prompt mints the same provisional v4 turn the Conversation tab does (parity); any
    // other prompt-shaped row (context note, subagent prompt) keeps the row builder (setup bucket).
    const liveRow = _liveRowFromStreamEvent(evt) || {};
    const promptKey = String(liveRow.stableKey || evt.id || evt.data?.id || '');
    const createdAtMs = Number(liveRow.createdAtMs) || Date.now();
    const humanPrompt = liveRow.kind === 'user_prompt' && (!liveRow.provenance || liveRow.provenance === 'human');
    const turn = (humanPrompt ? MR.buildTurns([{
      turnId: String(liveRow.turnId || `live:${promptKey}`), ordinal: null, kind: 'human', provisional: true,
      startedAtMs: createdAtMs, endedAtMs: createdAtMs, rowCount: 1, byteCount: String(liveRow.text || '').length,
      prompt: { stableKey: promptKey, text: String(liveRow.text ?? record.text ?? ''), createdAtMs, provenance: 'human' },
      entries: [],
    }], ctx) : MR.buildTurns([record], ctx))[0];
    // The card just minted IS the newest turn: it can never read "No response recorded".
    const promptCtx = Object.assign({}, ctx, { latestTurnId: String(turn.key || '').slice(5) });
    MR.recomputeTurnStatus(turn, promptCtx);
    const node = _mintConversationTurnNode(turn, promptCtx);
    _assignConversationRowId(node, evt);
    _removeConversationState(container);
    container.appendChild(node); if (typeof DisclosureState !== 'undefined' && DisclosureState) DisclosureState.apply(node, sessionId); // A freshly minted prompt-turn card restores any stored disclosure host it contains
    _linkConversationDocumentReferences(container, node);
    return node;
  }
  let host = _latestConversationTurnNode(container);
  if (!host) {
    host = Array.from(container.children || []).find(child => child?.classList?.contains('setup-turn')) || null;
  }
  if (!host) {
    const setup = MR.emptyTurn('setup:' + sessionId, 'setup');
    host = _mintConversationTurnNode(setup, ctx, { expanded: true });
    // The setup card goes after the sentinel/placeholder, not above the IntersectionObserver target.
    container.insertBefore(host, _firstConversationContentChild(container));
  }
  const body = MR.getPromptTurnBody(host);
  if (!body) return null;
  const bucket = typeof MR.turnBucketFor === 'function' ? MR.turnBucketFor(record) : 'responses';
  const state = _reviewTurnState(host);
  let el = null;
  if (record.kind && bucket !== 'responses') {
    const idx = state[bucket].length;
    state[bucket].push(record);
    state._order.push({ type: bucket, record });
    const htmlFn = bucket === 'context' ? MR.renderContextNoteHtml : MR.renderReasoningRecordHtml;
    el = MR._cardElFromHtml(htmlFn(record, idx));
    if (el) body.appendChild(el);
  } else {
    el = renderConversationEvent(evt);
    if (el) {
      state.responses.push(record);
      state._order.push({ type: 'responses', record });
      el._convRawText = (evt.data && evt.data.text) || evt.text || '';
      const superseded = _reviewSupersedeStreamingPrefix(body, el, el._convRawText);
      if (superseded) el = superseded;
      else body.appendChild(el);
    }
  }
  if (!el) return null;
  _assignConversationRowId(el, evt);
  _removePromptTurnEmpty(body);
  MR.recomputeTurnStatus(state, ctx);
  MR.refreshPromptTurnMeta(host, state);
  _linkConversationDocumentReferences(container, el); if (typeof DisclosureState !== 'undefined' && DisclosureState) DisclosureState.apply(el, sessionId); // The just-appended live row comes back open if the user had expanded it
  return el;
}

function _commitReviewStreamEvent(sessionId, container, msg, coordinator) {
  const parentUuid = msg.data?.parentUuid;
  let seen = _streamState._parentUuidSeen.get(sessionId);
  if (!seen) {
    seen = _createBoundedSeenSet(STREAM_SEEN_SET_LIMIT);
    _streamState._parentUuidSeen.set(sessionId, seen);
  }
  _syncPromptNavFromStreamEvent(sessionId, msg);

  // Replace BY STABLE ID: the server stamps the same canonical id on the live event and the
  // durable row, so an in-place update lands even when the row carries no data-parent-uuid.
  const existing = coordinator.findNode({
    messageId: msg.id || msg.data?.id,
    parentUuid,
    turnId: msg.turnId || msg.data?.turnId,
  });
  if (existing) {
    // A prompt card matched by parent id is already on the page; only a row is replaced. A MERGED
    // answer (several folded row keys) is never replaced by one re-delivered row.
    if (!existing.classList?.contains('prompt-turn') && !existing.dataset?.stableKeys) {
      const newEl = renderConversationEvent(msg);
      coordinator.unindexSubtree(existing);
      if (newEl) {
        if (parentUuid) { _assignConversationParentUuid(newEl, parentUuid); seen.add(parentUuid); }
        _linkConversationDocumentReferences(container, newEl);
        existing.replaceWith(newEl); if (typeof DisclosureState !== 'undefined' && DisclosureState) DisclosureState.apply(newEl, sessionId); // A freshly rendered durable row inherits the live row's stored open state (the disclosure-store alias covers the live->durable id swap)
        coordinator.indexSubtree(newEl);
        _trackCoordinatorRenderedTurn(coordinator, newEl);
      } else {
        existing.remove();
      }
    }
    _markConversationEventSeen(sessionId, msg);
    return;
  }

  if (_conversationEventAlreadySeen(sessionId, msg)) {
    if (parentUuid) seen.add(parentUuid);
    return;
  }

  const duplicatePromptTurn = _findDuplicateConversationPromptTurn(container, msg);
  if (duplicatePromptTurn) {
    coordinator.unindexSubtree(duplicatePromptTurn);
    _conversationStampPromptTurn(duplicatePromptTurn, msg);
    _assignConversationRowId(duplicatePromptTurn, msg);
    if (parentUuid) {
      _assignConversationParentUuid(duplicatePromptTurn, parentUuid);
      seen.add(parentUuid);
    }
    coordinator.indexSubtree(duplicatePromptTurn);
    coordinator.trackRenderedTurn(duplicatePromptTurn);
    _markConversationEventSeen(sessionId, msg);
    return;
  }

  const el = _appendReviewLiveEvent(container, msg, _defaultTurnCtx(container, sessionId));
  if (!el) return; // Skip empty events
  if (parentUuid) {
    _assignConversationParentUuid(el, parentUuid);
    seen.add(parentUuid);
  }
  _markConversationEventSeen(sessionId, msg);
  coordinator.indexSubtree(el);
  _trackCoordinatorRenderedTurn(coordinator, el);
}

// Prime the conversation view with the full cached history from
// GET /api/session/messages. Treats the view like a server-rendered
// snapshot, then lets stream-events layer on as live deltas.
//
// Idempotent: if a prime is already in flight for this session, returns
// the same promise. If priming has already completed, returns immediately.
// Call this on stream-init; stream-events arriving during the HTTP fetch
// are buffered in _streamState._pendingEvents and flushed after prime.
// Pagination support for chat-style conversation loading. The server returns
// complete semantic turns for this view so pages never start inside a long
// tool-heavy turn without the owning prompt.
const CONVERSATION_TURN_PAGE_SIZE = 12;

// Beacon for
// a blank conversation. Armed once per Conv-view open (see _primeConversationView below); if
// nothing renderable is on screen 5s later, send ONE `conversation-blank` client-diag beacon
// so a session wedged on a degraded/pending envelope forever is visible in
// session_diagnostics instead of silently showing "No transcript messages found for this
// session." forever with no signal. Modeled on _reportReconnectOverlayStuck
// (public/index.html:5041-5056) -- one setTimeout per open, no recurring timer, cleared on
// success (the callback is a no-op once real content lands) or on view switch.
function _clearConversationBlankBeacon(sessionId) {
  if (!_streamState._blankBeaconTimers) return;
  const timer = _streamState._blankBeaconTimers.get(sessionId);
  if (timer) {
    clearTimeout(timer);
    _streamState._blankBeaconTimers.delete(sessionId);
  }
}

function _sendClientDiagBeacon(id, event, details) {
  try {
    const socket = (typeof window !== 'undefined' && (window._ws || window.state?.ws))
      || (typeof state !== 'undefined' ? state.ws : null);
    if (!id || !socket || socket.readyState !== 1) return;
    const message = { type: 'client-diag', id, event, details: details || {} };
    if (typeof send === 'function') send(message);
    else if (typeof window !== 'undefined' && typeof window.send === 'function') window.send(message);
  } catch (_) {
    /* expected: diagnostic beacons are best-effort and must never affect rendering */
  }
}

// Deliberately independent of _conversationViewHasRenderableContent below: that helper is
// the site of the bug itself (it counts the "No transcript messages found" empty-state div as
// renderable content, which is exactly what lets the blank state latch). This beacon needs
// to catch that case, not reproduce it, so it treats a bare `conversationState === 'empty'`
// child the same as no child at all -- blank -- while still recognizing a visible
// loading/error status as "not blank" (the user has feedback, even if not rows yet).
function _conversationViewLooksBlankForBeacon(convView) {
  if (!convView) return true;
  const turnList = convView._ctmConversationStructure?.turnList;
  const children = turnList?.children || convView.children;
  // The loading skeleton, the error state and every banner/chip live OUT of
  // the scroller and into `.conversation-chrome`. Scanning only the turn list
  // would report "blank" on every slow cold open, exactly while the user IS
  // being told the history is loading.
  const chromeChildren = convView._ctmConversationChrome?.children || [];
  if ((!children || children.length === 0) && chromeChildren.length === 0) return true;
  let hasRow = false;
  let hasVisibleStatus = false;
  const scan = (child, fromChrome) => {
    if (!child) return;
    if (_isConversationControlNode(child)) {
      // A banner/chip in the chrome IS visible feedback; one in the turn list
      // (legacy surfaces) is not a transcript row either way.
      if (fromChrome) hasVisibleStatus = true;
      return;
    }
    const conversationState = child.dataset?.conversationState;
    if (conversationState === 'loading' || conversationState === 'error') { hasVisibleStatus = true; return; }
    if (conversationState === 'empty') return; // the exact bug this beacon exists to catch
    if (!fromChrome) hasRow = true;
  };
  Array.from(children || []).forEach(child => scan(child, false));
  Array.from(chromeChildren).forEach(child => scan(child, true));
  return !hasRow && !hasVisibleStatus;
}

function _recordConversationPageResult(sessionId, page) {
  if (!sessionId) return;
  if (!_streamState._lastPageResult) _streamState._lastPageResult = new Map();
  _streamState._lastPageResult.set(sessionId, {
    status: String(page?.result?.status || ''),
    reason: String(page?.result?.reason || ''),
  });
}

function _armConversationBlankBeacon(sessionId, convView) {
  if (!sessionId || !convView) return;
  if (!_streamState._blankBeaconTimers) _streamState._blankBeaconTimers = new Map();
  _clearConversationBlankBeacon(sessionId);
  const openedAt = Date.now();
  const timer = setTimeout(() => {
    _streamState._blankBeaconTimers.delete(sessionId);
    try {
      if (_streamState.activeView.get(sessionId) !== 'conversation') return;
      if (!_conversationViewLooksBlankForBeacon(convView)) return;
      const lastPage = _streamState._lastPageResult?.get(sessionId) || null;
      _sendClientDiagBeacon(sessionId, 'conversation-blank', {
        msSinceOpen: Date.now() - openedAt,
        lastPageStatus: lastPage?.status || '',
        lastReason: lastPage?.reason || '',
      });
    } catch (_) {
      /* expected: diagnostic beacons are best-effort and must never affect rendering */
    }
  }, 5000);
  _streamState._blankBeaconTimers.set(sessionId, timer);
}

// A
// degraded/pending ("transient") conversation page must never latch as a false-empty
// conversation. It gets a bounded retry ladder instead: 1s -> 2s -> 4s -> 8s -> cap 10s,
// never terminal. Pure so the sequence and its abuse bound (continuous transient
// results over 60s stay bounded to a handful of retries) are unit-testable without DOM/timers.
const _CONVERSATION_TRANSIENT_ESCALATION_MS = 30000;

// The ladder itself (1 s, 2 s, 4 s, 8 s, 10 s cap) lives in conversation-loading-state.js so the
// older-history lane retries on the SAME schedule as the prime.
function _conversationTransientRetryDelay(attempt, retryAfterMs) {
  return _conversationLoadingApi.retryLadderDelay(attempt, retryAfterMs);
}

// Advances (or starts) the per-session retry streak and returns the delay/escalation for
// this attempt. Reset happens separately via _resetConversationTransientRetry once a
// non-transient page arrives.
function _nextConversationTransientRetryState(sessionId, { retryAfterMs = 0, now = Date.now() } = {}) {
  if (!_streamState._transientRetry) _streamState._transientRetry = new Map();
  const existing = _streamState._transientRetry.get(sessionId) || null;
  const streakStartedAt = existing?.streakStartedAt ?? now;
  const attempt = existing ? existing.attempt + 1 : 0;
  const delayMs = _conversationTransientRetryDelay(attempt, retryAfterMs);
  const escalate = (now - streakStartedAt) >= _CONVERSATION_TRANSIENT_ESCALATION_MS;
  const entry = { timer: existing?.timer || null, attempt, streakStartedAt };
  _streamState._transientRetry.set(sessionId, entry);
  return { delayMs, escalate, attempt };
}

function _resetConversationTransientRetry(sessionId) {
  if (!_streamState._transientRetry) return;
  const existing = _streamState._transientRetry.get(sessionId);
  if (existing?.timer) clearTimeout(existing.timer);
  _streamState._transientRetry.delete(sessionId);
}

function _armConversationTransientRetry(sessionId, convView, delayMs) {
  if (!sessionId || !convView) return;
  if (!_streamState._transientRetry) _streamState._transientRetry = new Map();
  const existing = _streamState._transientRetry.get(sessionId) || { attempt: 0, streakStartedAt: Date.now() };
  if (existing.timer) clearTimeout(existing.timer);
  const timer = setTimeout(() => {
    const current = _streamState._transientRetry.get(sessionId);
    if (current) current.timer = null;
    if (_streamState.activeView.get(sessionId) !== 'conversation') return;
    _primeConversationView(sessionId, convView, { force: true, fresh: true });
  }, Math.max(0, Number(delayMs) || 0));
  timer?.unref?.();
  existing.timer = timer;
  _streamState._transientRetry.set(sessionId, existing);
}

// Import truth: one place decides whether this surface's turns are being
// read while the importer is behind. `store_behind` is the ONLY honest input
// for MR.recomputeTurnStatus's `import_gap` reason; without it a response-less
// turn claims the provider dropped the answer when the rows simply have not
// landed yet.
function _rememberConversationImportState(convView, page) {
  if (!convView?.dataset) return 'in_sync';
  const next = page?.readiness?.reason === 'rows_behind' ? 'store_behind' : 'in_sync';
  convView.dataset.importState = next;
  return next;
}

function _conversationImportState(container) {
  // _rememberConversationImportState stamps the flag on
  // the `.conversation-view` element, but every live caller of _defaultTurnCtx
  // passes the TURN LIST (a descendant) — reading the dataset off whatever was
  // handed in made the live path permanently `in_sync`, so an import_gap turn
  // was reported as provider_dropped. Resolve up to the owning surface.
  const surface = (typeof container?.closest === 'function' && container.closest('.conversation-view')) || container;
  return surface?.dataset?.importState === 'store_behind' ? 'store_behind' : 'in_sync';
}

function _conversationViewHasRenderableContent(convView) {
  if (!convView) return false;
  const turnList = convView._ctmConversationStructure?.turnList;
  const children = turnList?.children || convView.children;
  if (!children || children.length === 0) return false;
  return Array.from(children).some((child) => {
    if (!child) return false;
    if (_isConversationControlNode(child)) return false;
    if (child.dataset?.conversationSyncing) return false;
    if (child.dataset?.conversationState === 'loading') return false;
    if (child.dataset?.conversationState === 'empty') return false;
    return true;
  });
}

function _conversationViewHasTranscriptContent(convView) {
  if (!convView) return false;
  const turnList = convView._ctmConversationStructure?.turnList;
  const children = turnList?.children || convView.children;
  if (!children || children.length === 0) return false;
  return Array.from(children).some((child) => {
    if (!child) return false;
    if (_isConversationControlNode(child)) return false;
    if (child.dataset?.conversationSyncing) return false;
    if (child.dataset?.conversationState) return false;
    return true;
  });
}

// `.conversation-chrome` is a flex sibling ABOVE `.conversation-view`
// (inside the same surface wrapper), so no banner, chip, skeleton or retry
// button can ever change the scroller's content origin. It is mounted lazily
// because `createConversationView` builds the scroller before it is attached.
const _conversationSurfaceShown = (convView) => convView.isConnected !== false && convView.style?.display !== 'none';
function _ensureConversationChrome(convView) {
  if (!convView || typeof document === 'undefined') return null;
  if (typeof document.createElement !== 'function') return convView._ctmConversationChrome || null;
  let chrome = convView._ctmConversationChrome;
  if (!chrome) {
    chrome = document.createElement('div');
    chrome.className = 'conversation-chrome';
    chrome.setAttribute('role', 'status');
    chrome.setAttribute('aria-live', 'polite');
    chrome.setAttribute('aria-atomic', 'true');
    if (chrome.dataset) chrome.dataset.sessionId = convView.dataset?.sessionId || '';
    // Never undefined; born from the surface so Term mode never pins a chrome above the terminal.
    chrome.hidden = !_conversationSurfaceShown(convView);
    convView._ctmConversationChrome = chrome;
  }
  const parent = convView.parentNode;
  if (parent && chrome.parentNode !== parent && typeof parent.insertBefore === 'function') {
    parent.insertBefore(chrome, convView);
  }
  return chrome;
}

function _ensureConversationWindowStructure(convView) {
  if (!convView || typeof document === 'undefined') return {};
  if (typeof document.createElement !== 'function') return convView._ctmConversationStructure || {};
  const chrome = _ensureConversationChrome(convView);
  if (convView._ctmConversationStructure) return convView._ctmConversationStructure;
  const scrollViewport = document.createElement('div');
  scrollViewport.className = 'conversation-scroll-viewport';
  // This used to live inside `scrollViewport`, ABOVE
  // `turnList` — a real "Beginning of conversation" marker rendered 36px
  // inside the SCROLLER at scrollTop 0, over the 24px budget. Every
  // loading/status presentation lives in the chrome, outside
  // the scroller; the scroller's first content child stays the sentinel/
  // placeholder then the setup/first turn. Appended into `chrome` below.
  const historyEdgeStatus = document.createElement('div');
  historyEdgeStatus.className = 'conversation-history-edge-status';
  historyEdgeStatus.setAttribute('role', 'status');
  historyEdgeStatus.setAttribute('aria-live', 'polite');
  historyEdgeStatus.setAttribute('aria-atomic', 'true');
  historyEdgeStatus.hidden = true;
  const turnList = document.createElement('div');
  turnList.className = 'conversation-turn-list';
  turnList.dataset.turnMode = convView.dataset?.turnMode || 'conversation';
  turnList.dataset.sessionId = convView.dataset?.sessionId || '';
  turnList.setAttribute('role', 'log'); turnList.setAttribute('aria-label', 'Conversation'); // A log needs a name
  // "Show N more entries" rows (MR.createConversationTurn) ask for the elided entries of one turn.
  turnList.addEventListener('conversation-elided-expand', (event) => {
    _expandConversationElided(convView.dataset?.sessionId || '', convView, event.detail || {});
  });
  // Sentinel first, in-flight placeholder second, then the turns.
  const olderSentinel = document.createElement('div');
  olderSentinel.className = 'conversation-older-sentinel';
  olderSentinel.setAttribute('aria-hidden', 'true');
  const olderPlaceholder = document.createElement('div');
  olderPlaceholder.className = 'conversation-older-placeholder';
  olderPlaceholder.setAttribute('aria-hidden', 'true');
  olderPlaceholder.hidden = true;
  const afterSentinel = document.createElement('div');
  afterSentinel.className = 'conversation-sentinel after';
  afterSentinel.setAttribute('aria-hidden', 'true');
  const prior = Array.from(convView.children || []);
  convView.appendChild(scrollViewport);
  turnList.appendChild(olderSentinel);
  turnList.appendChild(olderPlaceholder);
  // Mounted lazily by _renderConversationHistoryEdge (so `.conversation-chrome:empty` can fire).
  scrollViewport.appendChild(turnList);
  scrollViewport.appendChild(afterSentinel);
  for (const child of prior) {
    if (_isConversationControlNode(child) || child.dataset?.conversationState) chrome.appendChild(child);
    else turnList.appendChild(child);
  }
  convView.classList?.add('conversation-windowed');
  convView._ctmConversationStructure = { root: convView, chrome, scrollViewport, historyEdgeStatus, turnList, olderSentinel, olderPlaceholder, afterSentinel };
  // One follow-bottom controller and one floating Jump button per scroller.
  const jumpSid = () => convView.dataset?.sessionId || '';
  convView._ctmFollow = _conversationUxApi.follow?.attachFollow ? _conversationUxApi.follow.attachFollow(convView, turnList, { onFollowChange: () => convView._ctmJump?.update(), onLayout: () => { convView._ctmJump?.update(); if (!convView.clientHeight) _conversationUxApi.pill?.hideUpdatePill(convView); } }) : null;
  convView._ctmJump = _conversationUxApi.jump?.mountJumpLatest ? _conversationUxApi.jump.mountJumpLatest(null, convView, { follow: convView._ctmFollow, list: turnList, unseenCount: () => Number(convView.dataset?.unseenNewCount || 0), hasNewer: () => convView.dataset?.newerAvailable === '1' || !!_streamState._conversationControllers?.get?.(jumpSid())?.hasNewer?.(), jumpLatest: () => _jumpToConversationLatest(jumpSid(), convView), reportError: (error) => _reportClientError('conversation-jump-latest', error, { sessionId: jumpSid() }) }) : null;
  return convView._ctmConversationStructure;
}

// ── Turn outline, jump and prev/next prompt ─────────────────
// The outline is one plain list of every turn in the session (ordinal · prompt preview · time),
// fetched with `outline=1` on prime and extended from the resident window as live turns arrive.
// It lives beside the chrome, outside the scroller. A click jumps with `around=<turnId>`.
function _conversationOutlineTimeText(ms) {
  const value = Number(ms);
  if (!Number.isFinite(value) || value <= 0) return '';
  try {
    return new Date(value).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  } catch {
    /* expected: an exotic locale can reject the option bag; the time is decoration */
    return new Date(value).toISOString();
  }
}

function _ensureConversationOutline(convView) {
  if (!convView || typeof document === 'undefined' || typeof document.createElement !== 'function') return null;
  let panel = convView._ctmConversationOutline;
  if (!panel) {
    panel = document.createElement('details');
    panel.className = 'conversation-outline';
    panel.dataset.sessionId = convView.dataset?.sessionId || '';
    const summary = document.createElement('summary');
    const summaryLabel = document.createElement('span'); summaryLabel.className = 'conversation-outline-label'; summary.appendChild(summaryLabel); // The count is its own span so the buttons beside it survive a recount
    const setAll = (open) => _conversationUxApi.jump?.setAllTurnsExpanded(_ensureConversationWindowStructure(convView).turnList, open, { setExpanded: (turn, value) => MR?.setPromptTurnExpanded?.(turn, value), remember: (turn, value) => { const sid = convView.dataset?.sessionId || ''; if (MR?.rememberPromptTurnChoice?.(turn, value, sid)) return; if (typeof DisclosureState !== 'undefined' && DisclosureState) DisclosureState.remember(turn, value, sid); } }); // The outline's Expand/Collapse all records each turn's choice through the renderer's own writer, so the next re-render honours it
    const actions = _conversationUxApi.jump?.createOutlineActions?.({ onExpandAll: setAll, onCollapseAll: setAll }); if (actions) summary.appendChild(actions);
    const list = document.createElement('ul');
    list.className = 'conversation-outline-list';
    panel.appendChild(summary);
    panel.appendChild(list);
    panel._ctmSummary = summaryLabel;
    panel._ctmList = list;
    panel.addEventListener('toggle', () => { if (!panel.open) return; _renderConversationOutlineRows(convView); _conversationUxApi.jump?.markCurrentOutlineRow(list, _conversationUxApi.follow?.turnAtTop(convView, _ensureConversationWindowStructure(convView).turnList)?.dataset?.turnId); }); // "you are here" on open
    list.addEventListener('click', (event) => {
      const row = event.target?.closest ? event.target.closest('.conversation-outline-row') : null;
      if (!row) return;
      _jumpToConversationTurn(convView.dataset?.sessionId || '', convView, row.dataset.turnId);
    });
    convView._ctmConversationOutline = panel;
  }
  const parent = convView.parentNode;
  if (parent && panel.parentNode !== parent && typeof parent.insertBefore === 'function') {
    // Above the chrome: the chrome stays the scroller's immediate sibling.
    const chrome = convView._ctmConversationChrome;
    parent.insertBefore(panel, chrome && chrome.parentNode === parent ? chrome : convView);
  }
  return panel;
}

function _renderConversationOutlineRows(convView) {
  const panel = convView?._ctmConversationOutline;
  if (!panel) return;
  const rows = convView._ctmOutlineRows || [];
  const summary = panel._ctmSummary;
  if (summary) summary.textContent = `Outline · ${rows.length} ${rows.length === 1 ? 'turn' : 'turns'}`;
  if (!panel.open) return;
  const list = panel._ctmList;
  if (!list) return;
  while (list.firstChild) list.removeChild(list.firstChild);
  for (const row of rows) {
    const item = document.createElement('li');
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'conversation-outline-row' + (row.kind === 'compaction' ? ' compaction' : '');
    button.dataset.turnId = row.turnId;
    button.dataset.ordinal = String(row.ordinal);
    const ordinal = document.createElement('span');
    ordinal.className = 'outline-ordinal';
    ordinal.textContent = String(row.ordinal);
    const preview = document.createElement('span');
    preview.className = 'outline-preview';
    preview.textContent = row.kind === 'compaction' ? 'Context compacted'
      : (row.kind === 'setup' ? 'Session setup' : (row.promptPreview || '(no prompt text)'));
    const time = document.createElement('span');
    time.className = 'outline-time';
    time.textContent = _conversationOutlineTimeText(row.startedAtMs);
    button.appendChild(ordinal);
    button.appendChild(preview);
    button.appendChild(time);
    item.appendChild(button);
    list.appendChild(item);
  }
}

function _setConversationOutline(convView, outline) {
  if (!Array.isArray(outline)) return;
  convView._ctmOutlineRows = outline.map(row => ({ ...row }));
  _ensureConversationOutline(convView);
  _renderConversationOutlineRows(convView);
}

// Turns the window holds that the outline does not (a live prompt): appended in window order. A
// placeholder `live:<key>` turn (a live row minted before its durable turn exists) is never an
// outline row: its id cannot be jumped to (around=live:... is a 400) and the durable turn that
// replaces it carries a different id, so any such row is dropped here.
function _extendConversationOutline(convView, turns) {
  const rows = convView?._ctmOutlineRows;
  if (!Array.isArray(rows) || !turns) return;
  let changed = false;
  for (let index = rows.length - 1; index >= 0; index -= 1) {
    if (String(rows[index].turnId).startsWith('live:')) { rows.splice(index, 1); changed = true; }
  }
  const known = new Set(rows.map(row => row.turnId));
  for (const turn of turns) {
    if (!turn || known.has(turn.turnId) || String(turn.turnId).startsWith('live:')) continue;
    const last = rows.length ? rows[rows.length - 1].ordinal : -1;
    rows.push({
      ordinal: Number.isInteger(turn.ordinal) ? turn.ordinal : last + 1,
      turnId: turn.turnId,
      kind: turn.kind || 'human',
      promptPreview: ((p) => { const o = typeof messageOrigin === 'function' ? messageOrigin({ ...(p || {}), kind: 'user_prompt' }) : null; return o && o.origin === 'session' ? ('Session update · ' + o.sender).trim() : String(p?.text || '').replace(/\s+/g, ' ').trim().slice(0, 120); })(turn.prompt),
      startedAtMs: Number(turn.startedAtMs) || Date.now(),
    });
    changed = true;
  }
  if (changed) _renderConversationOutlineRows(convView);
}

// "Newer activity": the reader is detached from the tail and the session moved on. The floating
// Jump-to-latest button (conversation-jump-latest.js) says so; it replaced the in-flow `.conversation-newer-chip`.
function _showConversationNewerChip(sessionId, convView) {
  if (!convView) return null;
  if (convView.dataset) convView.dataset.newerAvailable = '1';
  _ensureConversationWindowStructure(convView);
  convView._ctmJump?.update();
  return convView._ctmJump?.button || null;
}

function _hideConversationNewerChip(convView) {
  if (!convView) return;
  if (convView.dataset) delete convView.dataset.newerAvailable;
  convView._ctmJump?.update();
}

// Back to the tail: a FORCED prime replaces the detached window (the one caller that may).
async function _jumpToConversationLatest(sessionId, convView) {
  const controller = _conversationController(sessionId, convView);
  if (!controller) return false;
  convView._ctmJumpInFlight = true;
  try {
    controller.abortLanes('');
    controller.setAnchor({ followTail: true });
    let result;
    try {
      result = await controller.requestPage('latest', {
        fresh: true, replace: true, force: true, direction: 'prime', outline: true,
      });
    } catch (error) {
      _reportClientError('conversation-jump-latest', error, { sessionId });
      if (typeof toast === 'function') toast('Could not load the latest turns', { type: 'info' });
      return false;
    }
    if (result?.renderWindow) await controller.waitForProjection(result.renderWindow.revision);
    if (!result?.accepted) {
      if (typeof toast === 'function') toast('Could not load the latest turns', { type: 'info' });
      return false;
    }
    if (result.sourcePage?.outline) _setConversationOutline(convView, result.sourcePage.outline); const latestStructure = _ensureConversationWindowStructure(convView); const tailNode = Array.from(latestStructure.turnList?.children || []).pop(); if (typeof SessionUpdateRuns !== 'undefined' && SessionUpdateRuns.revealSessionUpdateRunForEl) SessionUpdateRuns.revealSessionUpdateRunForEl(tailNode, latestStructure.turnList); if (typeof TurnActivityFold !== 'undefined' && TurnActivityFold.revealActivityForEl) TurnActivityFold.revealActivityForEl(tailNode, latestStructure.turnList); // The tail of a run of updates is a collapsed member -- "Latest" must reveal it; the tail may sit inside a folded activity strip
    if (convView._ctmFollow) convView._ctmFollow.follow(); else convView.scrollTop = convView.scrollHeight; // Back at the tail, following resumes
    if (convView.dataset) convView.dataset.unseenNewCount = '0';
    _hideConversationNewerChip(convView);
  } finally {
    convView._ctmJumpInFlight = false;
  }
  _conversationOlderLane(sessionId, convView)?.recheck();
  _recheckConversationNewer(sessionId, convView);
  _scheduleConversationPromptJumpUpdate(sessionId, convView);
  return true;
}

async function _jumpToConversationTurn(sessionId, convView, turnId) {
  const wanted = String(turnId || '');
  if (!wanted || !convView) return false;
  const structure = _ensureConversationWindowStructure(convView);
  const findNode = () => Array.from(structure.turnList?.children || [])
    .find(node => node?.dataset?.turnId === wanted) || null;
  // While a jump is between "window replaced" and "card landed", neither edge may page: a page
  // requested now would capture (and later restore) the pre-jump viewport.
  convView._ctmJumpInFlight = true; convView._ctmFollow?.release(); // An outline/prompt jump ends follow-bottom before the window is replaced
  try {
    let node = findNode();
    if (!node) {
      const controller = _conversationController(sessionId, convView);
      if (!controller) return false;
      controller.abortLanes('around');
      controller.setAnchor({ turnId: wanted, followTail: false });
      let result;
      try {
        result = await controller.requestPage(`around:${wanted}`, {
          around: wanted, direction: 'around', replace: true,
        });
      } catch (error) {
        _reportClientError('conversation-jump', error, { sessionId, turnId: wanted });
        if (typeof toast === 'function') toast('Could not load that part of the conversation', { type: 'info' });
        return false;
      }
      if (result?.renderWindow) await controller.waitForProjection(result.renderWindow.revision);
      if (!result?.accepted) {
        if (typeof toast === 'function') toast('Could not load that part of the conversation', { type: 'info' });
        return false;
      }
      node = findNode();
    }
    if (!node) return false; if (typeof SessionUpdateRuns !== 'undefined' && SessionUpdateRuns.revealSessionUpdateRunForEl) SessionUpdateRuns.revealSessionUpdateRunForEl(node, structure.turnList); if (typeof TurnActivityFold !== 'undefined' && TurnActivityFold.revealActivityForEl) TurnActivityFold.revealActivityForEl(node, structure.turnList); // The deep link may name a member of a collapsed run; possibly a folded activity member too
    // Cards outside the viewport carry a height ESTIMATE (content-visibility:auto) until they render,
    // so the target's offset keeps shifting for a few frames after the first scroll: hold the card at
    // the top until it has been stable for three consecutive frames (bounded).
    let stable = 0;
    for (let attempt = 0; attempt < 24 && stable < 3; attempt += 1) {
      const delta = node.getBoundingClientRect().top - convView.getBoundingClientRect().top - 8;
      if (attempt > 0 && Math.abs(delta) <= 2) stable += 1;
      else {
        stable = 0;
        const top = Math.max(0, Number(convView.scrollTop || 0) + delta);
        if (convView.scrollTo) convView.scrollTo({ top, behavior: 'auto' });
        else convView.scrollTop = top;
      }
      if (typeof requestAnimationFrame !== 'function') break;
      await new Promise(resolve => requestAnimationFrame(() => resolve()));
    }
    const landed = _conversationController(sessionId, convView);
    if (landed) _syncConversationControllerAnchor(landed, convView);
  } finally {
    convView._ctmJumpInFlight = false;
  }
  // Landed. Let both sentinels take over: the resident window may now touch either edge of history.
  _conversationOlderLane(sessionId, convView)?.recheck();
  _recheckConversationNewer(sessionId, convView);
  _scheduleConversationPromptJumpUpdate(sessionId, convView);
  return true;
}

// Alt+ArrowUp / Alt+ArrowDown on the Conv surface: previous / next human prompt. Resident turns
// scroll directly; an older or newer one is fetched with `around=`. Returns true when the Conv
// surface owns the key.
// True when the Conv surface owns Alt+Up/Down (the key handler stands down while typing).
function conversationPromptNavOwns(sessionId) {
  if (typeof document === 'undefined' || _streamState.activeView.get(sessionId) !== 'conversation') return false;
  const convView = document.querySelector(`.conversation-view[data-session-id="${CSS.escape(sessionId)}"]`);
  return !!convView && _conversationViewIsVisible(sessionId, convView);
}
if (typeof window !== 'undefined') window.conversationPromptNavOwns = conversationPromptNavOwns;

function conversationPromptNavGo(sessionId, dir) {
  if (typeof document === 'undefined' || _streamState.activeView.get(sessionId) !== 'conversation') return false;
  const convView = document.querySelector(`.conversation-view[data-session-id="${CSS.escape(sessionId)}"]`);
  if (!convView || !_conversationViewIsVisible(sessionId, convView)) return false;
  const nodes = _conversationPromptTurnNodes(convView);
  const edge = convView.getBoundingClientRect().top;
  let current = null;
  for (const node of nodes) {
    if (node.getBoundingClientRect().top <= edge + 12) current = node;
    else break;
  }
  const humanIds = (convView._ctmOutlineRows || []).length
    ? convView._ctmOutlineRows.filter(row => row.kind === 'human').map(row => row.turnId)
    : nodes.map(node => node.dataset.turnId);
  let targetId = null;
  if (!current) {
    targetId = dir < 0 ? null : (humanIds[0] || null);
  } else {
    const at = humanIds.indexOf(current.dataset.turnId);
    const scrolledIntoCurrent = current.getBoundingClientRect().top < edge - 12;
    if (dir < 0 && scrolledIntoCurrent) targetId = current.dataset.turnId;
    else if (at >= 0) targetId = humanIds[at + dir] || null;
  }
  if (targetId) {
    _jumpToConversationTurn(sessionId, convView, targetId).catch(error => {
      _reportClientError('conversation-prompt-nav', error, { sessionId });
    });
  }
  return true;
}
if (typeof window !== 'undefined') window.conversationPromptNavGo = conversationPromptNavGo;

// The elided middle of a huge turn, fetched whole with `entries=` and merged into the resident turn.
async function _fetchConversationEntries(sessionId, entriesCursor) {
  let lastError = null;
  for (const candidate of _conversationLookupCandidates(sessionId)) {
    let url = `/api/session/messages?id=${encodeURIComponent(candidate.id)}`
      + `&conversationContract=4&entries=${encodeURIComponent(entriesCursor)}`;
    if (candidate.projectEntry) url += `&project=${encodeURIComponent(candidate.projectEntry)}`;
    try {
      const resp = await fetch(url, { cache: 'no-store' });
      if (!resp.ok) throw new Error(`entries request failed (${resp.status})`);
      const body = await resp.json();
      if (Array.isArray(body?.entries)) return body.entries;
      throw new Error('entries response carried no entries');
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError || new Error('no lookup id for entries');
}

async function _expandConversationElided(sessionId, convView, detail) {
  return _conversationHydrationActions(sessionId).expandEntries(detail);
}

function _setConversationBusy(container, busy) {
  if (!container || typeof container.setAttribute !== 'function') return;
  container.setAttribute('aria-busy', busy ? 'true' : 'false');
}

function _nextPrimeToken(sessionId) {
  const next = (_streamState._primeToken.get(sessionId) || 0) + 1;
  _streamState._primeToken.set(sessionId, next);
  return next;
}

function _primeStillCurrent(sessionId, token, convView) {
  return _streamState._primeToken.get(sessionId) === token
    && _streamState._primingTarget.get(sessionId) === convView;
}

function _primeCanCommit(sessionId, token, convView) {
  return _primeStillCurrent(sessionId, token, convView)
    && _conversationSurfaceIsVisible(sessionId, convView);
}

// Strips harness-injected hyphenated tag blocks from transcript text. Its only remaining caller is
// _messagesToEvents (a Node-test-only surface): the LIVE lane no longer cleans text — a kind-less
// live user row fails closed to a notice, never the human's prompt. `{ keepIfEmpty: true }`
// keeps a prompt that is nothing BUT such blocks rather than emitting an empty card.
function _cleanSystemXml(t, options) {
  const raw = String(t || '');
  const cleaned = raw
    .replace(/<([a-z][a-z0-9]*(?:-[a-z0-9]+)+)[^>]*>[\s\S]*?<\/\1>/gi, '')
    .replace(/<\/?[a-z][a-z0-9]*(?:-[a-z0-9]+)+[^>]*>/gi, '')
    .trim();
  return cleaned || (options && options.keepIfEmpty ? raw.trim() : '');
}

function _messageTextForConversationEvent(message) {
  if (!message || typeof message !== 'object') return '';
  const direct = message.text ?? message.content ?? message.message ?? '';
  if (typeof direct === 'string') return direct;
  if (Array.isArray(direct)) {
    return direct.map(part => {
      if (typeof part === 'string') return part;
      if (!part || typeof part !== 'object') return '';
      return part.text || part.content || part.message || '';
    }).filter(Boolean).join('\n');
  }
  if (direct && typeof direct === 'object') return direct.text || direct.content || direct.message || '';
  return '';
}

function _subagentEventsForTranscriptMessage(message, metadata, index) {
  metadata = metadata && typeof metadata === 'object' ? metadata : {};
  const subagent = metadata.subagent && typeof metadata.subagent === 'object' ? metadata.subagent : null;
  const toolName = String(metadata.tool || metadata.toolName || metadata.name || '').toLowerCase().replace(/[\s_-]+/g, '');
  const kind = String(metadata.kind || '').toLowerCase();
  const callId = String(metadata.callId || metadata.call_id || metadata.toolCallId || metadata.tool_call_id || '');
  const timestamp = message && message.timestamp || '';
  const line = (value, limit = 500) => String(value || '').replace(/\s+/g, ' ').trim().slice(0, limit);
  const events = [];
  if (kind === 'tool_call' && /^(task|agent)$/.test(toolName) && callId) {
    const parentId = String(subagent && subagent.parentToolUseId || '');
    events.push({
      id: 'history:subagent:' + callId + ':spawn', type: 'subagent.updated', timestamp,
      ids: { taskId: callId, toolCallId: callId },
      data: {
        id: callId,
        parentId,
        type: line(metadata.taskAgentType || metadata.agentType || metadata.task_agent_type || metadata.tool || 'agent', 80),
        title: line(metadata.taskDescription || metadata.description || metadata.task_description || 'Delegated task', 240),
        status: 'running', startedAt: timestamp, toolCallId: callId,
      },
    });
    return events;
  }
  if (kind === 'tool_result' && /^(task|agent)$/.test(toolName) && callId) {
    const result = line(_messageTextForConversationEvent(message));
    events.push({
      id: 'history:subagent:' + callId + ':result:' + String(message.id || index), type: 'subagent.updated', timestamp,
      ids: { taskId: callId, toolCallId: callId },
      data: { id: callId, status: metadata.isError === true ? 'failed' : 'completed', result,
        transcriptSummary: result, toolCallId: callId },
    });
    return events;
  }
  if (subagent && subagent.parentToolUseId) {
    const id = String(subagent.parentToolUseId);
    const transcriptSummary = message.role === 'assistant' ? line(_messageTextForConversationEvent(message)) : '';
    const data = {
      id,
      agentId: String(subagent.id || ''),
      type: line(subagent.agentType || 'agent', 80),
      title: line(subagent.description || (message.role === 'system' ? _messageTextForConversationEvent(message) : '') || 'Delegated task', 240),
      toolCallId: id,
      ...(transcriptSummary ? { transcriptSummary } : {}),
    };
    events.push({ id: 'history:subagent:' + id + ':transcript:' + String(message.id || index), type: 'subagent.updated', timestamp,
      ids: { taskId: id, toolCallId: id }, data });
  }
  return events;
}

function _messagesToEvents(messages, sessionId = '') {
  return messages
    .filter(m => m.role === 'user' || m.role === 'assistant' || m.role === 'system' ||
      m.role === 'tool' || m.type === 'tool_result')
    .flatMap((m, index) => {
      const rawText = _messageTextForConversationEvent(m);
      const cleanedUserText = m.role === 'user'
        ? _cleanSystemXml(rawText, { keepIfEmpty: m.kind === 'user_prompt' && (m.provenance || 'human') === 'human' })
        : rawText;
      const isSystemOnlyUser = m.role === 'user' && rawText && !cleanedUserText;
      const isToolResult = m.role === 'tool' || m.type === 'tool_result';
      const type = isToolResult ? 'tool_result' : (m.role === 'system' || isSystemOnlyUser) ? 'summary' : m.role;
      const metadata = m.metadata && typeof m.metadata === 'object' ? m.metadata : {};
      const toolCallId = String(m.toolCallId || m.tool_call_id || m.toolUseId || m.tool_use_id ||
        metadata.toolCallId || metadata.tool_call_id || metadata.toolUseId || metadata.tool_use_id || '');
      const toolName = String(m.name || m.toolName || metadata.name || metadata.toolName || '');
      const historyIndex = Number(m.historyIndex ?? m.messageIndex ?? m.message_index);
      const ids = {
        ...(m.id ? { messageId: m.id } : {}),
        ...(toolCallId ? { toolCallId } : {}),
      };
      const data = {
        text: type === 'summary' ? rawText : cleanedUserText,
        model: m.model || '',
        parentUuid: m.parentUuid,
        ...(Object.keys(ids).length ? { ids } : {}),
      };
      if (isToolResult) Object.assign(data, {
        name: toolName, toolName, toolCallId, status: m.status || metadata.status || 'completed',
      });
      if (m.image_refs) data.image_refs = m.image_refs;
      if (m.imageRefs) data.imageRefs = m.imageRefs;
      if (m.attachments) data.attachments = m.attachments;
      if (m.images) data.images = m.images;
      if (m.contentBlocks) data.contentBlocks = m.contentBlocks;
      if (m.contentOverflow && Number.isSafeInteger(Number(m.historyIndex)) && sessionId) {
        data.contentOverflow = {
          sessionId: String(sessionId),
          messageIndex: Number(m.historyIndex),
          originalBytes: Math.max(0, Number(m.contentOverflow.originalBytes) || 0),
        };
      }
      // Structured-capture rows (tool cards, reasoning, dividers) and subagent
      // tags need their metadata on the event or MR.messageMeta can't see it.
      if (m.metadata) data.metadata = m.metadata;
      const evt = {
        type,
        data,
        timestamp: m.timestamp,
        ...(Number.isSafeInteger(historyIndex) && historyIndex >= 0 ? { historyIndex } : {}),
        ...(Object.keys(ids).length ? { ids } : {}),
        ...(m.recordKey ? { recordKey: m.recordKey } : {}),
        ...(m.historyRowUuid ? { historyRowUuid: m.historyRowUuid } : {}),
        ...(m.orderKey ? { orderKey: m.orderKey } : {}),
        ...(m.syntheticKind ? { syntheticKind: m.syntheticKind } : {}),
        ...(m.historySpan ? { historySpan: { ...m.historySpan } } : {}),
      };
      // Carry the server-stamped stable id (lib/message-identity.js) so the
      // client dedups / replaces by id instead of re-deriving identity.
      if (m.id) evt.id = m.id;
      if (m.id) evt.messageId = m.id;
      // carry the row's server-stamped kind (lib/conversation-page-v3.js's
      // _rowToMessage) onto the event so _assignConversationRowId can stamp
      // data-kind on the rendered row.
      if (typeof m.kind === 'string' && m.kind) evt.kind = m.kind;
      // MR.buildTurns types a record by `kind` + `provenance` and
      // groups it by `turnId`. All three are stamped on every durable row
      // (lib/conversation-page-v3.js:179-191); carry them so the window
      // projection can build real Turns instead of re-deriving from text.
      // `role` is NOT carried: `evt.type` already IS the render role for a
      // paged row (_messagesToEvents maps a system-only user row to 'summary'),
      // and tests/conversation-id-dedup.test.js pins this envelope's shape.
      if (typeof m.provenance === 'string' && m.provenance) evt.provenance = m.provenance;
      if (typeof m.turnId === 'string' && m.turnId) evt.turnId = m.turnId;
      return [evt].concat(_subagentEventsForTranscriptMessage(m, metadata, index));
    });
}

function _renderConversationState(container, text, kind = 'empty') {
  if (!container || typeof document === 'undefined') return null;
  // On a mounted conversation surface the chrome is
  // the ONE owner of every state node (skeleton, empty, error) — the scroller's
  // first content child is always the sentinel, the placeholder, then the
  // setup/first turn. A staged or standalone container (populateConversationView's
  // own callers, and the detached render target) is not a mounted surface and
  // still renders in place.
  const mounted = !!(container._ctmConversationStructure || container._ctmConversationChrome);
  const owner = (mounted ? _ensureConversationChrome(container) : null) || container;
  _removeConversationState(container);
  const el = _buildConversationStateNode(text, kind);
  owner.appendChild(el);
  return el;
}

// The empty state is first-page-only because _applyConversationPage receives only prime/catch-up pages (the normalized page
// carries olderCursor/newerCursor, never `cursor`); no `humanTurns` = older envelope.
function _renderConversationStoreEmptyState(convView, page) {
  if (!convView || !page || page.humanTurns == null) return null;
  const humanTurns = Number(page.humanTurns);
  if (humanTurns >= 1) {
    _removeConversationState(convView); // a page with prompts retires any earlier "stored no prompts" note
    return null;
  }
  if (humanTurns !== 0) return null;
  return _renderConversationState(convView, 'CTM stored no prompts from this session.'
    + (Number(page.total) > 0 ? ' The rows below are what it did capture.' : ''), 'empty');
}

function _buildConversationStateNode(text, kind = 'empty') {
  const el = document.createElement('div');
  el.className = 'conversation-state conversation-state-' + kind;
  el.dataset.conversationState = kind;
  el.style.cssText = [
    'margin:auto',
    'max-width:420px',
    'padding:32px 12px',
    'color:var(--fg-dim, #999)',
    'font-size:13px',
    'line-height:1.5',
    'text-align:center',
  ].join(';');
  if (kind === 'loading') {
    el.setAttribute('role', 'status');
    el.setAttribute('aria-live', 'polite');
    el.style.display = 'inline-flex';
    el.style.alignItems = 'stretch';
    el.style.flexDirection = 'column';
    el.style.justifyContent = 'center';
    el.style.gap = '10px';
    const heading = document.createElement('span');
    heading.className = 'conversation-loading-heading';
    const spinner = document.createElement('span');
    spinner.className = 'conversation-loading-spinner';
    spinner.setAttribute('aria-hidden', 'true');
    const label = document.createElement('span');
    label.className = 'conversation-loading-label';
    label.textContent = text;
    heading.appendChild(spinner);
    heading.appendChild(label);
    el.appendChild(heading);
    const skeleton = document.createElement('span');
    skeleton.className = 'conversation-loading-skeleton';
    skeleton.setAttribute('aria-hidden', 'true');
    for (let index = 0; index < 3; index += 1) {
      const row = document.createElement('span');
      row.className = 'conversation-loading-skeleton-row';
      skeleton.appendChild(row);
    }
    el.appendChild(skeleton);
  } else {
    el.textContent = text;
  }
  return el;
}

// The initial-loading skeleton is chrome, not content — it renders into
// `.conversation-chrome` (outside the scroller) so it cannot shift the
// scroller's content origin while the first page is in flight.
function _renderConversationLoading(container) {
  if (!container || _conversationViewHasTranscriptContent(container)) return null;
  _setConversationBusy(container, true);
  const chrome = _ensureConversationChrome(container);
  if (!chrome) return null;
  _removeConversationState(container);
  const el = _buildConversationStateNode('Loading conversation history...', 'loading');
  chrome.appendChild(el);
  return el;
}

// The controller declined a tail page of a NEW generation because the reader is detached.
// Re-prime around the turn they are on (its turnId); only when that turn is gone, go to the tail.
async function _reprimeConversationDetachedAnchor(controller, rejection, projectionAnchor) {
  const turnId = rejection?.anchorTurnId ? String(rejection.anchorTurnId) : '';
  if (turnId) {
    try {
      const around = await controller.requestPage(`around:${turnId}`, {
        around: turnId, direction: 'around', replace: true, fresh: true, projectionAnchor,
      });
      if (around?.accepted || _conversationRequestSuperseded(around)) return around;
    } catch (error) {
      if (error?.name === 'AbortError') return { accepted: false, reason: 'aborted' };
      /* expected: the anchor turn no longer exists in the new generation; fall back to the tail below */
    }
  }
  controller.setAnchor({ followTail: true });
  return controller.requestPage('latest', {
    fresh: true, replace: true, force: true, direction: 'prime', projectionAnchor, outline: true,
  });
}

// The controller's typed result for a request that a jump / lifecycle change replaced.
function _conversationRequestSuperseded(result) {
  return !!result && result.accepted === false
    && (result.reason === 'aborted' || result.reason === 'stale-request');
}

function _removeConversationState(container) {
  if (!container) return;
  const owners = [
    container._ctmConversationStructure?.turnList,
    container._ctmConversationChrome,
    container,
  ].filter((owner, index, all) => owner && all.indexOf(owner) === index);
  for (const owner of owners) {
    if (!owner.children) continue;
    for (const child of Array.from(owner.children)) {
      if (child?.dataset?.conversationState || String(child?.className || '').split(/\s+/).includes('conversation-state')) {
        if (typeof child.remove === 'function') child.remove();
        else if (typeof owner.removeChild === 'function') owner.removeChild(child);
      }
    }
  }
}

function _normalizeConversationPage(body) {
  if (!_conversationPageContractApi?.normalizeConversationPage) {
    throw new Error('conversation page contract is unavailable');
  }
  return _conversationPageContractApi.normalizeConversationPage(body);
}

function _normalizeConversationRowHwm(body) {
  const h = body && typeof body === 'object' && body.rowHwm && typeof body.rowHwm === 'object'
    ? body.rowHwm
    : (body?.freshness && typeof body.freshness === 'object' && body.freshness.rowHwm
      ? body.freshness.rowHwm
      : (body?.freshnessEnvelope && typeof body.freshnessEnvelope === 'object' && body.freshnessEnvelope.rowHwm
        ? body.freshnessEnvelope.rowHwm
        : body));
  if (!h || typeof h !== 'object') return null;
  const rowCount = Number(h.rowCount);
  const maxRowId = Number(h.maxRowId ?? h.rowMaxId);
  const maxMessageIndex = Number(h.maxMessageIndex ?? h.rowMaxMessageIndex);
  const rowMaxTimestamp = String(h.rowMaxTimestamp || '');
  const rawEpoch = h.projectionEpoch; // absent/empty projectionEpoch is UNKNOWN (null), never 0 (Number(null) === 0)
  const projectionEpoch = rawEpoch == null || rawEpoch === '' ? null : Number(rawEpoch);
  if (!Number.isFinite(rowCount) && !Number.isFinite(maxRowId) && !Number.isFinite(maxMessageIndex)
      && !Number.isFinite(projectionEpoch) && !rowMaxTimestamp) return null;
  return {
    rowCount: Number.isFinite(rowCount) ? rowCount : 0,
    maxRowId: Number.isFinite(maxRowId) ? maxRowId : 0,
    maxMessageIndex: Number.isFinite(maxMessageIndex) ? maxMessageIndex : -1,
    rowMaxTimestamp,
    projectionEpoch: Number.isFinite(projectionEpoch) ? projectionEpoch : null,
  };
}

function _mergeConversationRowHwm(...values) {
  let merged = null;
  for (const value of values) {
    const next = _normalizeConversationRowHwm(value);
    if (!next) continue;
    if (!merged) {
      merged = { ...next };
      continue;
    }
    merged.rowCount = Math.max(merged.rowCount, next.rowCount);
    merged.maxRowId = Math.max(merged.maxRowId, next.maxRowId);
    merged.maxMessageIndex = Math.max(merged.maxMessageIndex, next.maxMessageIndex);
    const epochValues = [merged.projectionEpoch, next.projectionEpoch].filter(Number.isFinite); merged.projectionEpoch = epochValues.length ? Math.max(...epochValues) : null; // Max of the finite epochs, else null
    const mergedTimestamp = Date.parse(merged.rowMaxTimestamp);
    const nextTimestamp = Date.parse(next.rowMaxTimestamp);
    if (
      Number.isFinite(nextTimestamp)
      && (!Number.isFinite(mergedTimestamp) || nextTimestamp > mergedTimestamp)
    ) {
      merged.rowMaxTimestamp = next.rowMaxTimestamp;
    }
  }
  return merged;
}

function _conversationRowHwmFromView(convView) {
  if (!convView) return null;
  if (convView._ctmRowHwm) return convView._ctmRowHwm;
  const ds = convView.dataset || {};
  return _normalizeConversationRowHwm({
    rowCount: Number(ds.rowCount || 0),
    rowMaxId: Number(ds.rowMaxId || 0),
    rowMaxMessageIndex: Number(ds.rowMaxMessageIndex || -1),
    rowMaxTimestamp: ds.rowMaxTimestamp || '',
    projectionEpoch: ds.projectionEpoch,
  });
}

function _conversationRowHwmBehind(current, incoming) {
  const cur = current || {};
  const next = incoming || {};
  const currentEpoch = Number.isFinite(cur.projectionEpoch) ? cur.projectionEpoch : null; // Epoch decides only when BOTH finite
  const incomingEpoch = Number.isFinite(next.projectionEpoch) ? next.projectionEpoch : null;
  if (currentEpoch !== null && incomingEpoch !== null && currentEpoch !== incomingEpoch) return incomingEpoch > currentEpoch;
  return Number(next.maxRowId || 0) > Number(cur.maxRowId || 0);
}

function _rememberConversationPageHwm(convView, page) {
  const hwm = _normalizeConversationRowHwm(page);
  if (!convView || !hwm) return;
  convView._ctmRowHwm = hwm;
  if (convView.dataset) {
    convView.dataset.rowCount = String(hwm.rowCount);
    convView.dataset.rowMaxId = String(hwm.maxRowId);
    convView.dataset.rowMaxMessageIndex = String(hwm.maxMessageIndex);
    convView.dataset.rowMaxTimestamp = hwm.rowMaxTimestamp || '';
    if (hwm.projectionEpoch === null) delete convView.dataset.projectionEpoch; // Unknown epoch is absent, not 0
    else convView.dataset.projectionEpoch = String(hwm.projectionEpoch);
  }
}

function _conversationPageSyncing(page) {
  if (!page || !(page.catchingUp || page.partial || page.result?.status === 'syncing')) return false;
  const recovery = page.recoveryState;
  const backfillLag = Number(recovery?.backfillLagBytes ?? page.dbBackfillLagBytes ?? 0);
  const cursorLag = Number(page.dbCursorLagBytes ?? page.dbLagBytes ?? 0);
  const foregroundLag = Math.max(0, cursorLag - backfillLag);
  if (backfillLag > 0 && foregroundLag <= 0) {
    if (recovery?.backfill === 'draining') return Number(recovery.drainRateBps || 0) > 0;
    if (recovery?.backfill === 'gated' || recovery?.backfill === 'parked') return false;
  }
  if (Number(page.dbBackfillLagBytes || 0) > 0
    && Number(page.dbCursorLagBytes || 0) <= Number(page.dbBackfillLagBytes || 0)) return false;
  const lagBytes = Number(page.dbLagBytes ?? page.dbCursorLagBytes ?? 1);
  const oldestLagMs = Number(page.dbOldestLagMs || 0);
  const pendingEvents = Number(page.dbPendingEvents || 0);
  return (Number.isFinite(lagBytes) ? lagBytes : 1) > 0
    || (Number.isFinite(oldestLagMs) ? oldestLagMs : 0) > 0
    || (Number.isFinite(pendingEvents) ? pendingEvents : 0) > 0;
}

function _conversationPageNeedsRefresh(page) {
  if (!page) return true;
  if (page.transient) return true;
  if (page.catchingUp || page.partial) return true;
  const envelope = page.freshnessEnvelope;
  if (!envelope || typeof envelope !== 'object') return false;
  if (String(envelope.staleReason || '')) return true;
  const generatedAtMs = Math.max(0, Number(envelope.generatedAtMs || 0));
  return generatedAtMs > 0 && Date.now() - generatedAtMs > 120_000;
}

function _setConversationHistoryBanner(convView, kind = '', options = {}) {
  if (!convView || typeof document === 'undefined') return;
  const scrollAnchor = _captureConversationScrollAnchor(convView);
  const restoreScroll = () => _restoreConversationScrollAnchor(convView, scrollAnchor);
  const chrome = _ensureConversationChrome(convView) || convView;
  let banner = chrome.querySelector(':scope > .conversation-history-banner');
  if (!kind) {
    if (banner) banner.remove();
    if (convView.dataset) delete convView.dataset.historyBanner;
    restoreScroll();
    return;
  }
  if (kind === 'backfill' && convView.dataset?.backfillBannerDismissed === '1') {
    restoreScroll();
    return;
  }
  if (!banner) {
    banner = document.createElement('div');
    banner.className = 'conversation-history-banner';
    banner.setAttribute('role', kind === 'error' ? 'alert' : 'status');
    banner.style.cssText = [
      'display:flex', 'align-items:center',
      'gap:8px', 'margin:0 10px 8px', 'padding:7px 9px', 'border:1px solid var(--border)',
      'background:var(--bg-elevated, var(--bg))', 'color:var(--fg)', 'border-radius:6px',
      'font-size:11px', 'line-height:16px', 'box-shadow:0 4px 14px rgba(0,0,0,.22)',
    ].join(';');
    chrome.appendChild(banner);
  }
  banner.dataset.kind = kind;
  banner.dataset.message = String(options.message || '');
  banner.setAttribute('role', kind === 'error' ? 'alert' : 'status');
  banner.setAttribute('aria-live', options.announce === false ? 'off' : (kind === 'error' ? 'assertive' : 'polite'));
  banner.setAttribute('aria-atomic', 'true');
  if (typeof banner.appendChild !== 'function') {
    restoreScroll();
    return;
  }
  if (typeof banner.replaceChildren === 'function') banner.replaceChildren();
  else {
    while (banner.firstChild && typeof banner.removeChild === 'function') {
      banner.removeChild(banner.firstChild);
    }
    banner.textContent = '';
  }
  const text = document.createElement('span');
  text.textContent = options.message || '';
  text.style.flex = '1';
  banner.appendChild(text);
  if (typeof options.retry === 'function') {
    const retry = document.createElement('button');
    retry.type = 'button';
    retry.className = 'mini-btn';
    retry.textContent = 'Retry';
    retry.addEventListener('click', options.retry);
    banner.appendChild(retry);
  }
  if (typeof options.onDismiss === 'function') {
    const dismiss = document.createElement('button');
    dismiss.type = 'button';
    dismiss.className = 'mini-btn';
    dismiss.textContent = 'Dismiss';
    dismiss.setAttribute('aria-label', 'Dismiss history status');
    dismiss.addEventListener('click', () => {
      const dismissAnchor = _captureConversationScrollAnchor(convView);
      options.onDismiss();
      banner.remove();
      _restoreConversationScrollAnchor(convView, dismissAnchor);
    });
    banner.appendChild(dismiss);
  }
  if (convView.dataset) convView.dataset.historyBanner = kind;
  restoreScroll();
}

function _clearConversationHistoryBanner(convView) {
  _setConversationHistoryBanner(convView);
}

function _historyEdgePresentation(input = {}) {
  if (_conversationLoadingApi?.deriveHistoryEdgeState) {
    return _conversationLoadingApi.deriveHistoryEdgeState(input);
  }
  return { state: 'idle', message: '', visible: false, action: '', severity: 'status' };
}

function _renderConversationHistoryEdge(convView, presentation) {
  const structure = _ensureConversationWindowStructure(convView);
  const edge = structure.historyEdgeStatus;
  if (!edge) return;
  const anchor = _captureConversationScrollAnchor(convView);
  const state = presentation || _historyEdgePresentation();
  edge.hidden = state.visible !== true;
  edge.dataset.state = String(state.state || 'idle');
  edge.setAttribute('role', state.severity === 'alert' ? 'alert' : 'status');
  edge.setAttribute('aria-live', state.severity === 'alert' ? 'assertive' : 'polite');
  if (typeof edge.replaceChildren === 'function') edge.replaceChildren();
  else {
    while (edge.firstChild && typeof edge.removeChild === 'function') edge.removeChild(edge.firstChild);
    edge.textContent = '';
  }
  if (state.visible) {
    const label = document.createElement('span');
    label.className = 'conversation-history-edge-label';
    label.textContent = state.message || '';
    edge.appendChild(label);
    if (structure.chrome && edge.parentNode !== structure.chrome) {
      structure.chrome.appendChild(edge);
    }
  } else if (edge.parentNode && typeof edge.remove === 'function') {
    edge.remove();
  }
  _restoreConversationScrollAnchor(convView, anchor);
}

// The edge strip only ever describes the HISTORY (still indexing /
// beginning of conversation). In-flight older pages are the lane's placeholder
// and older-page failures are the chrome's Retry banner — neither is rendered
// inside the scroller any more, so neither can move the content origin.
function _setConversationHistoryEdgeState(convView, loading = {}) {
  if (!convView || typeof document === 'undefined') return;
  const state = String(loading.state || loading.phase || 'idle');
  if (state === 'backfilling' || state === 'indexing') {
    _renderConversationHistoryEdge(convView, _historyEdgePresentation({ phase: 'indexing' }));
    return;
  }
  // "Beginning of conversation" comes ONLY from the server's hasOlder:false verdict, never
  // from an empty or short page.
  const diagnostics = _conversationTimelineDiagnostics(convView.dataset?.sessionId || '');
  if (diagnostics && diagnostics.olderVerdict === false && diagnostics.residentTurnCount > 0) {
    _renderConversationHistoryEdge(convView, _historyEdgePresentation({ phase: 'beginning' }));
    return;
  }
  _renderConversationHistoryEdge(convView, _historyEdgePresentation());
}

function _presentConversationLoadingState(sessionId, convView, input = {}, retry) {
  const status = _conversationLoadingState({
    hasContent: _conversationViewHasTranscriptContent(convView),
    ...input,
  });
  const previousState = String(convView?.dataset?.historyState || '');
  const previousMessage = _ensureConversationChrome(convView)
    ?.querySelector?.(':scope > .conversation-history-banner')?.dataset?.message || '';
  _conversationController(sessionId, convView)?.transitionLoading(status);
  if (convView?.dataset) convView.dataset.historyState = status.state;
  // A dismissed delay banner stays hidden this episode (state and fetch untouched); any non-delay alert resets it.
  if (convView?.dataset && status.dismissKey && convView.dataset.historyBannerDismissed === status.dismissKey) { _clearConversationHistoryBanner(convView); return status; }
  if (convView?.dataset && !status.dismissKey && status.severity === 'alert') delete convView.dataset.historyBannerDismissed;
  const pillApi = _conversationUxApi.pill;
  if (status.state === 'idle') {
    _setConversationHistoryBanner(convView); pillApi?.hideUpdatePill(convView);
    return status;
  }
  // Catching-up / refreshing are a delayed overlay pill that never resizes the
  // scroller; every other state keeps its in-flow banner (and takes the pill down).
  if (pillApi?.isPillState(status.state)) {
    _clearConversationHistoryBanner(convView);
    pillApi.showUpdatePill(convView, pillApi.updatePillText(input.pendingEvents));
    return status;
  }
  pillApi?.hideUpdatePill(convView);
  if (status.state === 'backfilling') {
    _setConversationHistoryEdgeState(convView, status);
    _clearConversationHistoryBanner(convView);
    return status;
  }
  if (previousState === status.state && previousMessage === status.message) return status;
  _setConversationHistoryBanner(convView, status.severity === 'alert' ? 'error' : status.state, {
    message: status.message,
    retry: status.action === 'retry' && typeof retry === 'function' ? retry : null,
    announce: previousState !== status.state,
    onDismiss: status.dismissKey ? () => { convView.dataset.historyBannerDismissed = status.dismissKey; } : null,
  });
  return status;
}

function _setConversationSyncing(convView, syncing, message = 'Syncing newest agent activity...') {
  if (!convView || typeof document === 'undefined') return;
  if (!_conversationSurfaceShown(convView)) {
    if (convView.dataset) convView.dataset.syncing = syncing ? '1' : '0';
    return;
  }
  const chrome = _ensureConversationChrome(convView) || convView;
  let chip = chrome.querySelector(':scope > .conversation-syncing-chip');
  if (!syncing) {
    if (chip) chip.remove();
    if (convView.dataset) convView.dataset.syncing = '0';
    return;
  }
  if (!chip) {
    chip = document.createElement('div');
    chip.className = 'conversation-syncing-chip';
    chip.dataset.conversationSyncing = '1';
    chip.setAttribute('role', 'status');
    chip.textContent = message; // Its look lives in css/conversation-chrome.css, with a light-theme override
    chrome.appendChild(chip);
  }
  if (chip.textContent !== message) chip.textContent = message;
  if (convView.dataset) convView.dataset.syncing = '1';
}

// The chip reports how long ago the rendered page was generated. Its text used to be written
// ONLY when a fetch reached this function and was never revisited, so a view whose refresh had
// stopped kept displaying whatever it last said — "Synced 1 min ago", forever, over hours-old
// content. Worse, the age was floored at one minute, so the frozen text was always the most
// reassuring value available. The age now ticks on a shared timer and reads truthfully at every
// scale, which is what makes a stalled tab visible instead of silently wrong.
const _CONVERSATION_FRESHNESS_TICK_MS = 15_000;
const _conversationFreshnessBadges = new Set();
let _conversationFreshnessTicker = null;

function _conversationFreshnessAgeText(ageMs) {
  const minutes = Math.floor(Math.max(0, ageMs) / 60_000);
  if (minutes < 1) return 'Synced just now';
  if (minutes < 60) return `Synced ${minutes} min ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `Synced ${hours}h ago`;
  return `Synced ${Math.floor(hours / 24)}d ago`;
}

function _paintConversationFreshnessBadge(badge) {
  const generatedAtMs = Math.max(0, Number(badge?.dataset?.generatedAtMs || 0));
  const staleReason = String(badge?.dataset?.staleReason || '');
  const reason = staleReason
    ? ` · ${staleReason === 'import-quarantined' ? 'import paused' : 'history catching up'}`
    : '';
  const age = generatedAtMs > 0
    ? _conversationFreshnessAgeText(Date.now() - generatedAtMs)
    : 'Sync age unknown';
  badge.textContent = `${age}${reason} · Retry`;
}

function _stopConversationFreshnessTicker() {
  if (!_conversationFreshnessTicker) return;
  clearInterval(_conversationFreshnessTicker);
  _conversationFreshnessTicker = null;
}

// Repaints every mounted chip and drops the ones whose view is gone. Exported so the age can be
// advanced deterministically in tests instead of waiting on wall-clock.
function _refreshConversationFreshnessBadges() {
  for (const badge of [..._conversationFreshnessBadges]) {
    if (badge.isConnected === false || !badge.parentNode) {
      _conversationFreshnessBadges.delete(badge);
      continue;
    }
    _paintConversationFreshnessBadge(badge);
  }
  if (_conversationFreshnessBadges.size === 0) _stopConversationFreshnessTicker();
}

function _ensureConversationFreshnessTicker() {
  if (_conversationFreshnessTicker || typeof setInterval !== 'function') return;
  _conversationFreshnessTicker = setInterval(
    _refreshConversationFreshnessBadges,
    _CONVERSATION_FRESHNESS_TICK_MS,
  );
  _conversationFreshnessTicker.unref?.();
}

function _renderConversationFreshnessBadge(sessionId, convView, page) {
  if (!convView || typeof document === 'undefined') return;
  const envelope = page?.freshnessEnvelope || null;
  const generatedAtMs = Math.max(0, Number(envelope?.generatedAtMs || 0));
  const ageMs = generatedAtMs > 0 ? Math.max(0, Date.now() - generatedAtMs) : 0;
  const staleReason = String(envelope?.staleReason || '');
  // Resolve through the tracked set first: a selector miss must not silently mint a second
  // chip for the same view (nor strand the old one, which would then tick on forever).
  const chrome = _ensureConversationChrome(convView) || convView;
  let badge = null;
  for (const tracked of _conversationFreshnessBadges) {
    if (tracked.parentNode === chrome) { badge = tracked; break; }
  }
  if (!badge) badge = chrome.querySelector?.(':scope > .conversation-freshness-chip') || null;
  if ((!staleReason && ageMs <= 120_000) || !envelope) {
    if (badge) {
      _conversationFreshnessBadges.delete(badge);
      badge.remove();
    }
    if (_conversationFreshnessBadges.size === 0) _stopConversationFreshnessTicker();
    return;
  }
  if (!badge) {
    badge = document.createElement('button');
    badge.type = 'button';
    badge.className = 'conversation-freshness-chip mini-btn';
    badge.style.cssText = 'margin:0 10px 6px auto;display:block;font-size:11px;';
    badge.addEventListener('click', () => {
      const pending = _conversationCatchUps.get(sessionId);
      if (pending && !pending.running) {
        _runConversationCatchUpFetch(sessionId, convView, pending.token, 0);
      } else {
        _primeConversationViewHandled(sessionId, convView, { force: true, fresh: true });
      }
    });
    chrome.appendChild(badge);
  }
  badge.dataset.generatedAtMs = String(generatedAtMs);
  badge.dataset.staleReason = staleReason;
  _conversationFreshnessBadges.add(badge);
  _paintConversationFreshnessBadge(badge);
  badge.title = envelope?.debt?.reason ? `History status: ${envelope.debt.reason}` : 'Refresh conversation history';
  _ensureConversationFreshnessTicker();
}

function _handleConversationPrimeFailure(sessionId, token, convView, error) {
  _reportClientError('conversation-prime', error, { sessionId, token });
  const owner = _streamState._primingTarget.get(sessionId)
    || _streamState._primedTarget.get(sessionId);
  if (_streamState._primeToken.get(sessionId) !== token || owner !== convView) return false;
  _setConversationSyncing(convView, false);
  return true;
}

function _primeConversationViewHandled(sessionId, convView, opts) {
  const promise = _primeConversationView(sessionId, convView, opts);
  const token = _streamState._primeToken.get(sessionId);
  return Promise.resolve(promise).catch((error) => {
    _handleConversationPrimeFailure(sessionId, token, convView, error);
  });
}

function _candidateProjectEntry(...values) {
  for (const value of values) {
    const raw = String(value || '').trim();
    if (raw && /^[a-zA-Z0-9._-]+$/.test(raw)) return raw;
  }
  return '';
}

function _addLookupCandidate(candidates, seen, id, projectEntry) {
  const cleanId = String(id || '').trim();
  if (!cleanId) return;
  const cleanProject = _candidateProjectEntry(projectEntry);
  const key = cleanId + '\n' + cleanProject;
  if (seen.has(key)) return;
  seen.add(key);
  candidates.push({ id: cleanId, projectEntry: cleanProject });
}

function _addLookupCandidateList(candidates, seen, ids, projectEntry) {
  if (!ids) return;
  const values = Array.isArray(ids) ? ids : String(ids || '').split(',');
  for (const value of values) _addLookupCandidate(candidates, seen, value, projectEntry);
}

function _conversationLookupCandidates(sessionId) {
  const candidates = [];
  const seen = new Set();
  const session = (typeof state !== 'undefined' && state?.sessions?.get)
    ? state.sessions.get(sessionId)
    : null;
  const meta = session?.meta || {};
  const recentList = (typeof allRecentSessions !== 'undefined' && Array.isArray(allRecentSessions))
    ? allRecentSessions
    : [];
  const recent = recentList.find(s => s && (
    s.id === sessionId || s.session_id === sessionId || s.ctmSessionId === sessionId || s.ctm_session_id === sessionId
      || s.sessionId === sessionId || s.provisionalId === sessionId
  )) || {};
  const projectEntry = _candidateProjectEntry(
    meta.claudeProjectDir, meta.projectEntry, meta.project_entry,
    recent.claudeProjectDir, recent.projectEntry, recent.project_entry
  );

  // Ask the server by CTM tab ID first. The server owns the canonical
  // ctm_sessions -> agent_sessions mapping and can merge 1:N agent transcripts.
  _addLookupCandidate(candidates, seen, sessionId, projectEntry);
  _addLookupCandidateList(candidates, seen, meta.agentSessionIds || meta.agent_session_ids, projectEntry);
  _addLookupCandidateList(candidates, seen, recent.agentSessionIds || recent.agent_session_ids, projectEntry);
  _addLookupCandidate(candidates, seen, meta.agentSessionId, projectEntry);
  _addLookupCandidate(candidates, seen, meta.agentSessionToken, projectEntry);
  _addLookupCandidate(candidates, seen, meta.sessionToken, projectEntry);
  _addLookupCandidate(candidates, seen, meta.claudeSessionId, projectEntry);
  _addLookupCandidate(candidates, seen, recent.agentSessionId || recent.agent_session_id, projectEntry);
  _addLookupCandidate(candidates, seen, recent.agentSessionToken || recent.agent_session_token, projectEntry);
  _addLookupCandidate(candidates, seen, recent.claudeSessionId || recent.claude_session_id, projectEntry);
  return candidates;
}

// The JSON body of a non-200 answer (503 reason/retryAfterMs, 409 reprimeAround, 400 reason), or
// null when there is none: an error answer must classify by status even without a body.
function _conversationErrorBody(resp) {
  return typeof resp?.json === 'function' ? resp.json().catch(() => null) : Promise.resolve(null);
}

/**
 * Fetch one contract-v4 page of WHOLE turns (lib/conversation-page-v4.js). No `before`/`around`
 * yields the tail page (the prime); `before=<turnCursor>` pages older, `after=` newer,
 * `around=<turnId|ordinal>` re-centres. Resolves a normalized page, or a legacy pending envelope
 * (`transient`) the server still answers with when its canonical reader is degraded. Rejects with
 * a typed error: code CTM_CONVERSATION_HISTORY_DEFERRED (503, carries `reason`/`retryAfterMs`),
 * CTM_CONVERSATION_HISTORY_TIMEOUT, CTM_CONVERSATION_HISTORY_HTTP_ERROR (400 invalid_request).
 * A 409 range-invalidated resolves a page with status 'range-invalidated' and `reprimeAround`.
 */
async function _fetchConversationPage(sessionId, opts) {
  opts = opts || {};
  const candidates = _conversationLookupCandidates(sessionId);
  let emptyCandidatePage = null;
  let firstTransientPage = null;
  let deferredError = null;
  let hardError = null;
  for (const candidate of candidates) {
    let url = `/api/session/messages?id=${encodeURIComponent(candidate.id)}`
      + `&conversationContract=4&limitTurns=${CONVERSATION_TURN_PAGE_SIZE}`;
    if (opts.around != null) url += `&around=${encodeURIComponent(opts.around)}`;
    else if (opts.cursor) url += `&${opts.direction === 'newer' ? 'after' : 'before'}=${encodeURIComponent(opts.cursor)}`;
    if (Number.isInteger(opts.residentOrdinal)) url += `&resident=${opts.residentOrdinal}`;
    if (opts.outline) url += '&outline=1';
    if (candidate.projectEntry) url += `&project=${encodeURIComponent(candidate.projectEntry)}`;
    if (opts.fresh && !opts.cursor && opts.around == null) url += '&nocache=1';
    let resp;
    const timeoutMs = Math.max(1, Number(opts.timeoutMs) || 20_000);
    // Bulk page reads queue through CTMNet (js/net-scheduler.js), deadline armed at dispatch; with no CTMNet this is today's plain fetch and call-time timer.
    const _net = (typeof window !== 'undefined' && window.CTMNet) || (typeof globalThis !== 'undefined' && globalThis.CTMNet) || null;
    const bulk = _net && typeof _net.bulk === 'function' ? _net.bulk : null;
    const controller = bulk ? null : new AbortController();
    const abortFromOwner = () => controller.abort(opts.signal?.reason);
    if (!bulk) { if (opts.signal?.aborted) abortFromOwner(); else opts.signal?.addEventListener?.('abort', abortFromOwner, { once: true }); }
    const timeout = bulk ? null : setTimeout(() => controller.abort(), timeoutMs);
    try {
      resp = bulk ? await bulk(url, { cache: 'no-store' }, { timeoutMs, signal: opts.signal }) : await fetch(url, { cache: 'no-store', signal: controller.signal });
    } catch (error) {
      if (opts.signal?.aborted) throw error;
      if (bulk ? error?.name === 'TimeoutError' : controller.signal.aborted) {
        hardError = new Error(`Conversation history request timed out after ${timeoutMs}ms`);
        hardError.code = 'CTM_CONVERSATION_HISTORY_TIMEOUT';
      } else { hardError = error; }
      continue;
    } finally {
      if (timeout) clearTimeout(timeout);
      if (!bulk) opts.signal?.removeEventListener?.('abort', abortFromOwner);
    }
    if (resp.status === 503) {
      const failure = await _conversationErrorBody(resp);
      deferredError = new Error('Conversation history is temporarily deferred');
      deferredError.code = 'CTM_CONVERSATION_HISTORY_DEFERRED';
      deferredError.status = 503;
      deferredError.reason = String(failure?.reason || '');
      const headerMs = Number(resp.headers?.get?.('Retry-After') || 1) * 1000;
      deferredError.retryAfterMs = Math.max(500, Number(failure?.retryAfterMs) || headerMs);
      continue;
    }
    if (resp.status === 409) {
      const stale = await _conversationErrorBody(resp);
      const stalePage = _normalizeConversationPage({ ...(stale || {}), contractVersion: 4 });
      _recordConversationPageResult(sessionId, stalePage);
      return { ...stalePage, status: 'range-invalidated' };
    }
    if (!resp.ok) {
      const failure = await _conversationErrorBody(resp);
      hardError = new Error(`Conversation history request failed (${resp.status})`);
      hardError.code = 'CTM_CONVERSATION_HISTORY_HTTP_ERROR';
      hardError.status = resp.status;
      hardError.reason = String(failure?.reason || '');
      continue;
    }
    const body = await resp.json();
    const page = _normalizeConversationPage(body);
    if (page.contractVersion === 4) {
      // Turns are the page: there is no flat message list (the builder consumes TurnRecords).
    } else if (page.transient) {
      // A degraded canonical reader still answers the pending envelope (200, transient): not
      // content and not an error; the caller's retry ladder owns it.
      if (!Number.isFinite(Number(page.retryAfterMs)) || Number(page.retryAfterMs) <= 0) {
        const headerRetryAfter = Number(resp.headers?.get?.('Retry-After'));
        if (Number.isFinite(headerRetryAfter) && headerRetryAfter > 0) page.retryAfterMs = headerRetryAfter * 1000;
      }
      if (!firstTransientPage) firstTransientPage = page;
      continue;
    } else {
      hardError = new Error('Conversation history answered an unexpected contract');
      hardError.code = 'CTM_CONVERSATION_HISTORY_HTTP_ERROR';
      continue;
    }
    // The v4 envelope carries no `readiness`; the Conversation view needs it for the same reason
    // the Review path does (public/js/core/session-commands.js:19): a syncing page means the
    // importer is behind, which turns a response-less turn's badge into the honest import-behind
    // wording.
    if (body && typeof body === 'object' && body.readiness) page.readiness = body.readiness;
    else if (page.status === 'syncing') page.readiness = { reason: 'rows_behind' };
    _recordConversationPageResult(sessionId, page);
    const staleReason = String(resp.headers?.get?.('X-Msg-Stale-Reason') || '');
    if (staleReason) {
      page.freshnessEnvelope = {
        generatedAtMs: Date.now(),
        staleReason,
      };
    }
    if (page.turns.length > 0 || opts.cursor || opts.around != null) return page;
    // An empty TAIL page from one lookup id: another candidate id may hold the session's turns.
    if (!emptyCandidatePage) emptyCandidatePage = page;
  }
  if (deferredError) throw deferredError;
  if (hardError) throw hardError;
  if (emptyCandidatePage) return emptyCandidatePage;
  if (firstTransientPage) return firstTransientPage;
  return null;
}

// The older edge carries no dataset cursor and no retry button of its own: `hasOlder`/
// `oldestCursor` come from the timeline store (the server's last verdict for the edge) and the
// Retry lives in the chrome's lane banner. This only refreshes the edge strip ("Beginning of
// conversation" iff the server said hasOlder:false).
function _updateOlderHistoryAvailability(sessionId, convView) {
  _setConversationHistoryEdgeState(convView, { state: 'idle' });
}

function _conversationPromptTurnNodes(convView) {
  const turnList = convView?._ctmConversationStructure?.turnList || convView;
  return Array.from(turnList?.children || []).filter((node) => node?.classList
    && node.classList.contains('prompt-turn') && !node.classList.contains('setup-turn'));
}

function _refreshCoordinatorRenderedTurns(coordinator, convView) {
  coordinator?.setRenderedTurns(_conversationPromptTurnNodes(convView));
}

function _trackCoordinatorRenderedTurn(coordinator, node) {
  const turn = node?.classList?.contains('prompt-turn')
    ? node
    : (node?.closest ? node.closest('.prompt-turn') : null);
  if (turn && !turn.classList?.contains('setup-turn')) coordinator?.trackRenderedTurn(turn);
}

// ONE older-page load. It resolves the lane's TYPED result: {applied:true} when a page landed,
// {end:true} when the server said there is nothing older, {failed:true, reason, retryable,
// retryAfterMs} for every transport/protocol failure. There is no bare `false` and no silent
// return: the lane's state machine turns each outcome into idle / end / a visible Retry.
// The lane itself calls recheck() after an applied page settles.
function _olderFailure(reason, retryable = true, retryAfterMs = 0) {
  return { failed: true, reason, retryable, retryAfterMs };
}

function _olderFailureFromError(error) {
  if (error?.name === 'AbortError') return _olderFailure('aborted');
  if (error?.code === 'CTM_CONVERSATION_HISTORY_DEFERRED') {
    return _olderFailure('transient', true, Number(error.retryAfterMs) || 0);
  }
  if (error?.code === 'CTM_CONVERSATION_HISTORY_TIMEOUT') return _olderFailure('timeout');
  return _olderFailure(String(error?.reason || 'error'));
}

// A stale/invalidated range (409, or a generation change under the cursor) is repaired by
// re-priming AROUND the oldest resident turn's ordinal; the store resets on the new generation.
async function _reprimeConversationAround(sessionId, convView, controller, ordinal, viewportAnchor) {
  let result;
  try {
    result = await controller.requestPage('around', {
      around: ordinal, direction: 'around', replace: true, fresh: true, projectionAnchor: viewportAnchor,
    });
  } catch (error) {
    return _olderFailureFromError(error);
  }
  if (result?.renderWindow) await controller.waitForProjection(result.renderWindow.revision);
  if (!result?.accepted) return _olderFailure(String(result?.reason || 'reprime-failed'));
  return { applied: true };
}

// A rejected edge page -> the lane's typed outcome. A stale/invalidated range re-primes around the
// resident window; `not-adjacent` (a jump moved the window under the request) hands back the
// CURRENT edge cursor to ask again from; anything else is a visible failure.
async function _conversationEdgeRejection(sessionId, convView, controller, result, viewportAnchor, direction, hop) {
  const reason = String(result?.reason || 'rejected');
  if (reason === 'range-invalidated' || reason === 'generation-mismatch') {
    const ordinal = Number.isInteger(result?.reprimeAround) ? result.reprimeAround : (controller.oldestOrdinal() ?? 0);
    return _reprimeConversationAround(sessionId, convView, controller, ordinal, viewportAnchor);
  }
  if (reason === 'not-adjacent' && hop < 2) {
    const newer = direction === 'newer';
    const more = newer ? controller.hasNewer() : controller.hasOlder();
    const current = newer ? controller.newestCursor() : controller.oldestCursor();
    return current && more ? { retryCursor: current } : { end: !more };
  }
  return _olderFailure(reason, result?.retryable !== false, Number(result?.retryAfterMs) || 0);
}

async function _loadConversationOlderPage(sessionId, convView, cursor, requestOptions = {}) {
  if (!convView) return _olderFailure('no-surface', false);
  if (convView._ctmJumpInFlight) return _olderFailure('aborted');
  const controller = _conversationController(sessionId, convView);
  if (!controller) return _olderFailure('no-controller', false);
  let olderCursor = String(cursor || controller.oldestCursor() || '');
  if (!olderCursor) return { end: !controller.hasOlder() };
  const viewportAnchor = _syncConversationControllerAnchor(controller, convView);
  for (let hop = 0; hop < 3; hop += 1) {
    let result;
    try {
      result = await controller.requestPage(`older:${olderCursor}`, {
        cursor: olderCursor,
        direction: 'older',
        // The resident edge this page extends: the store refuses it if a jump moved the window.
        edge: controller.oldestCursor(),
        projectionAnchor: viewportAnchor,
        residentOrdinal: controller.oldestOrdinal(),
        // The lane sets `replace` after a timeout so the request still parked in this lane cannot
        // dedupe the new one away.
        ...(requestOptions.replace ? { replace: true } : {}),
      });
    } catch (error) {
      return _olderFailureFromError(error);
    }
    if (result?.renderWindow) await controller.waitForProjection(result.renderWindow.revision);
    if (!result?.accepted) {
      const outcome = await _conversationEdgeRejection(sessionId, convView, controller, result, viewportAnchor, 'older', hop);
      if (!outcome.retryCursor) return outcome;
      olderCursor = outcome.retryCursor;
      continue;
    }
    const page = result.sourcePage;
    if (!page.turns.length && page.hasOlder && page.olderCursor && page.olderCursor !== olderCursor && hop < 2) {
      // v4 cannot produce turns:[] with hasOlder:true; if a server ever does, say so and ask
      // for the page it points at instead of treating the empty page as content.
      _sendClientDiagBeacon(sessionId, 'conversation-older-empty-page', { cursor: olderCursor });
      olderCursor = page.olderCursor;
      continue;
    }
    if (!page.turns.length && page.hasOlder) return _olderFailure('empty-page-with-older');
    _updateOlderHistoryAvailability(sessionId, convView);
    _refreshLatestPromptTurnStatus(sessionId, convView);
    _scheduleConversationPromptJumpUpdate(sessionId, convView);
    _restoreConversationScrollAnchor(convView, viewportAnchor);
    return controller.hasOlder() ? { applied: true } : { applied: true, end: true };
  }
  return _olderFailure('empty-page-with-older');
}

// ONE newer-page load, the mirror of _loadConversationOlderPage: a typed lane result, never a
// bare `false`; the lane owns loading/retry presentation, nothing here writes loading state.
async function _loadConversationNewerPage(sessionId, convView, cursor, requestOptions = {}) {
  if (!convView) return _olderFailure('no-surface', false);
  if (convView._ctmJumpInFlight) return _olderFailure('aborted');
  const controller = _conversationController(sessionId, convView);
  if (!controller) return _olderFailure('no-controller', false);
  if (!controller.hasNewer()) return { end: true };
  let newerCursor = String(cursor || controller.newestCursor() || '');
  if (!newerCursor) return _olderFailure('no-cursor', false);
  const viewportAnchor = _syncConversationControllerAnchor(controller, convView);
  for (let hop = 0; hop < 3; hop += 1) {
    let result;
    try {
      result = await controller.requestPage(`newer:${newerCursor}`, {
        cursor: newerCursor,
        direction: 'newer',
        edge: controller.newestCursor(),
        projectionAnchor: viewportAnchor,
        ...(requestOptions.replace ? { replace: true } : {}),
      });
    } catch (error) {
      return _olderFailureFromError(error);
    }
    if (result?.renderWindow) await controller.waitForProjection(result.renderWindow.revision);
    if (!result?.accepted) {
      const outcome = await _conversationEdgeRejection(sessionId, convView, controller, result, viewportAnchor, 'newer', hop);
      if (!outcome.retryCursor) return outcome;
      newerCursor = outcome.retryCursor;
      continue;
    }
    _updateOlderHistoryAvailability(sessionId, convView);
    _refreshLatestPromptTurnStatus(sessionId, convView);
    _scheduleConversationPromptJumpUpdate(sessionId, convView);
    _restoreConversationScrollAnchor(convView, viewportAnchor);
    if (!controller.hasNewer()) _hideConversationNewerChip(convView);
    return controller.hasNewer() ? { applied: true } : { applied: true, end: true };
  }
  return _olderFailure('not-adjacent');
}

// True while `convView` is the conversation view this prime token owns — DURING the prime
// (_primingTarget set) and AFTER it (_primedTarget set, the catch-up-poll phase). Token-gated:
// a newer prime advances _primeToken and invalidates an in-flight catch-up. (_primeStillCurrent
// only covers the in-prime phase, since the prime's finally deletes _primingTarget.)
function _conversationRenderCurrent(sessionId, token, convView) {
  if (_streamState._primeToken.get(sessionId) !== token) return false;
  return _streamState._primingTarget.get(sessionId) === convView
    || _streamState._primedTarget.get(sessionId) === convView;
}

// ONE turn builder. The window projection turns store records into
// `MR.buildTurns(records, ctx)` Turns and hydrates each with
// `MR.createConversationTurn(turn, { ctx })` — the same builder the Review
// string path uses — instead of re-deriving turns event-by-event.
//
// Durable rows carry no tool_call/tool_result at all: tool activity is not a
// conversation row (the former activity_summary kind
// was purged by migration v27). Only LIVE, not-yet-durable events still arrive
// as individual tool rows, so the projection DROPS them -- and marks each one
// seen, or a later live re-delivery would render it as a twin.
function _conversationProjectionRecord(evt) {
  const data = evt?.data && typeof evt.data === 'object' ? evt.data : {};
  const envelopeRole = evt?.type && evt.type !== 'stream-event' ? evt.type : '';
  const record = { ...data };
  record.role = String(data.role || data.type || envelopeRole || 'assistant');
  if (record.kind == null && evt?.kind) record.kind = evt.kind;
  if (record.provenance == null && evt?.provenance) record.provenance = evt.provenance;
  if (record.turnId == null && evt?.turnId) record.turnId = evt.turnId;
  if (record.historyIndex == null && evt?.historyIndex != null) record.historyIndex = evt.historyIndex;
  if (record.timestamp == null && evt?.timestamp) record.timestamp = evt.timestamp;
  if (record.id == null && evt?.id) record.id = evt.id;
  if (record.recordKey == null && evt?.recordKey) record.recordKey = evt.recordKey;
  return record;
}

async function _renderConversationWindowTurns(sessionId, convView, turnRecords, options = {}) {
  const structure = _ensureConversationWindowStructure(convView);
  const viewportAnchor = options.viewportAnchor || _captureConversationScrollAnchor(convView);
  _setConversationBusy(structure.turnList, true);
  try {
    const renderTarget = document.createElement('div');
    renderTarget.className = 'conversation-turn-list';
    renderTarget.dataset.sessionId = sessionId;
    renderTarget.dataset.turnMode = convView.dataset?.turnMode || 'conversation';
    const isCurrent = typeof options.isCurrent === 'function' ? options.isCurrent : () => true;
    const rendered = await _populateConversationTurnsFromRecords(renderTarget, sessionId, turnRecords, {
      isCurrent,
      importState: _conversationImportState(convView),
      latestTurnId: _conversationTurnCtx(sessionId, convView, turnRecords).latestTurnId,
    });
    if (!rendered) return false;
    if (!_conversationReconcileBudgetEnabled()) {
      _reconcileConversationPageDomLegacy(structure.turnList, renderTarget); if (typeof DisclosureState !== 'undefined' && DisclosureState) { DisclosureState.apply(structure.turnList, sessionId); DisclosureState.bind(structure.turnList, () => sessionId); } // The legacy reconcile also re-mounts the whole list
    } else {
      const reconciled = await _reconcileConversationPageDom(structure.turnList, renderTarget, {
        scrollContainer: convView,
        isCurrent,
        removeOmitted: true,
      });
      if (!reconciled) return false; if (typeof SessionUpdateRuns !== 'undefined' && SessionUpdateRuns.bindSessionUpdateRuns) SessionUpdateRuns.bindSessionUpdateRuns(structure.turnList); if (typeof TurnActivityFold !== 'undefined' && TurnActivityFold.bindTurnActivity) { TurnActivityFold.bindTurnActivity(structure.turnList); } if (typeof DisclosureState !== 'undefined' && DisclosureState) { DisclosureState.apply(structure.turnList, sessionId); DisclosureState.bind(structure.turnList, () => sessionId); } // The live list is the container that must carry the delegated toggle (the turns were minted then MOVED here); the same list carries the activity-strip toggle; re-apply the disclosure store and bind its toggle after every reconcile
    }
    _extendConversationOutline(convView, turnRecords);
    _scheduleConversationEdgeRecheck(sessionId, convView);
    const coordinator = _getRenderCoordinator(sessionId, convView);
    coordinator?.reindexContainer(structure.turnList);
    _refreshCoordinatorRenderedTurns(coordinator, convView);
    return true;
  } finally {
    _setConversationBusy(structure.turnList, false);
    _restoreConversationScrollAnchor(convView, viewportAnchor);
  }
}

// A live row re-projects ONLY the turn it changed: build that turn alone, replace its
// node in place by turn key, or place it in the newest-turn position. No other turn is rebuilt or moved.
async function _renderConversationChangedTurns(sessionId, convView, window, changedIds, options = {}) {
  const structure = _ensureConversationWindowStructure(convView);
  const turnList = structure.turnList;
  const viewportAnchor = options.viewportAnchor || _captureConversationScrollAnchor(convView);
  const isCurrent = typeof options.isCurrent === 'function' ? options.isCurrent : () => true;
  // A new newest turn also retires the previous one's Running badge, so the turn before each
  // changed turn is re-projected with it (an unchanged node is left alone by the fingerprint).
  const changed = new Set(changedIds);
  window.turns.forEach((turn, index) => {
    if (changed.has(turn.turnId) && index > 0) changed.add(window.turns[index - 1].turnId);
  });
  const changedTurns = window.turns.filter(turn => changed.has(turn.turnId));
  _setConversationBusy(turnList, true);
  try {
    const staged = document.createElement('div');
    staged.className = 'conversation-turn-list';
    staged.dataset.sessionId = sessionId;
    staged.dataset.turnMode = convView.dataset?.turnMode || 'conversation';
    const rendered = await _populateConversationTurnsFromRecords(
      staged, sessionId, changedTurns,
      {
        isCurrent,
        importState: _conversationImportState(convView),
        // The changed turns are a slice of the window: "latest" is the window's, not the slice's.
        latestTurnId: _conversationTurnCtx(sessionId, convView, window.turns).latestTurnId,
      },
    );
    if (!rendered) return false;
    _removeConversationState(turnList);
    const existingByKey = new Map();
    for (const node of Array.from(turnList.children || [])) {
      const key = _conversationTopLevelKey(node);
      if (key) existingByKey.set(key, node);
    }
    for (const node of Array.from(staged.children || [])) {
      const existing = existingByKey.get(_conversationTopLevelKey(node));
      if (existing) {
        _copyConversationDisclosureState(existing, node);
        if (_conversationNodeFingerprint(existing) !== _conversationNodeFingerprint(node)) existing.replaceWith(node);
      } else {
        turnList.appendChild(node);
      }
    }
    if (typeof SessionUpdateRuns !== 'undefined' && SessionUpdateRuns.bindSessionUpdateRuns) SessionUpdateRuns.bindSessionUpdateRuns(turnList); if (typeof TurnActivityFold !== 'undefined' && TurnActivityFold.bindTurnActivity) { TurnActivityFold.bindTurnActivity(turnList); } if (typeof DisclosureState !== 'undefined' && DisclosureState) { DisclosureState.apply(turnList, sessionId); DisclosureState.bind(turnList, () => sessionId); } _refreshLatestPromptTurnStatus(sessionId, turnList); // Same live list, same contract as the session-update runs above; re-apply the disclosure store after a changed-turn re-projection
    _extendConversationOutline(convView, changedTurns);
    const coordinator = _getRenderCoordinator(sessionId, convView);
    coordinator?.reindexContainer(turnList);
    _refreshCoordinatorRenderedTurns(coordinator, convView);
    return true;
  } finally {
    _setConversationBusy(turnList, false);
    _restoreConversationScrollAnchor(convView, viewportAnchor);
  }
}

function _scheduleConversationWindowProjection(sessionId, convView, window, options = {}) {
  if (!window) return Promise.resolve({ committed: false, reason: 'missing-window' });
  let state = _streamState._pendingConversationWindows.get(sessionId);
  if (!state) {
    state = { convView, pending: null, running: false, sequence: 0 };
    _streamState._pendingConversationWindows.set(sessionId, state);
  }
  state.convView = convView;
  const sequence = ++state.sequence;
  if (state.pending) {
    // The superseding window carries the latest state of every turn, so the turns the superseded
    // job was going to re-project are folded into this job (a full projection stays full).
    const previous = state.pending.options.changedTurnIds;
    const next = options.changedTurnIds;
    options = {
      ...options,
      changedTurnIds: previous && next ? Array.from(new Set([...previous, ...next])) : null,
    };
    state.pending.resolve({
      committed: false,
      superseded: true,
      revision: state.pending.window.revision,
    });
  }
  let resolveProjection;
  let rejectProjection;
  const completion = new Promise((resolve, reject) => {
    resolveProjection = resolve;
    rejectProjection = reject;
  });
  state.pending = {
    convView,
    window,
    options,
    sequence,
    resolve: resolveProjection,
    reject: rejectProjection,
  };
  if (state.running) return completion;
  state.running = true;
  Promise.resolve().then(async () => {
    while (state.pending) {
      const job = state.pending;
      state.pending = null;
      if (!_conversationViewIsVisible(sessionId, job.convView)) {
        job.resolve({ committed: false, reason: 'surface-hidden', revision: job.window.revision });
        continue;
      }
      try {
        const isCurrent = () => state.sequence === job.sequence
          && _conversationViewIsVisible(sessionId, job.convView);
        const changedIds = Array.isArray(job.options.changedTurnIds) ? job.options.changedTurnIds : null;
        const rendered = changedIds
          ? await _renderConversationChangedTurns(sessionId, job.convView, job.window, changedIds, {
            viewportAnchor: job.options.projectionAnchor || null,
            isCurrent,
          })
          : await _renderConversationWindowTurns(
            sessionId,
            job.convView,
            job.window.turns,
            { window: job.window, viewportAnchor: job.options.projectionAnchor || null, isCurrent },
          );
        const committed = rendered === true && state.sequence === job.sequence;
        job.resolve({
          committed,
          superseded: !committed && state.sequence !== job.sequence,
          revision: job.window.revision,
        });
      } catch (error) {
        job.reject(error);
      }
    }
  }).finally(() => {
    state.running = false;
    if (!state.pending) _streamState._pendingConversationWindows.delete(sessionId);
    else {
      const pending = state.pending;
      state.pending = null;
      _scheduleConversationWindowProjection(
        sessionId,
        pending.convView,
        pending.window,
        pending.options,
      ).then(pending.resolve, pending.reject);
    }
  });
  completion.catch(error => {
    _reportClientError('conversation-window-projection', error, { sessionId });
  });
  return completion;
}

// Render a fetched conversation page into the view (shared by the initial prime and the
// catch-up re-fetch below). Returns true once the chunked render completed for a current view.
async function _applyConversationPage(sessionId, convView, page, token, options = {}) {
  // A degraded/pending envelope must NEVER render or latch as an
  // authoritative empty conversation. Intercept before any merge/render happens — the page
  // carries zero messages anyway, so there is nothing worth merging — and arm a bounded
  // retry ladder instead of the false "No transcript messages found" state.
  if (page?.transient) {
    const hadContent = _conversationViewHasTranscriptContent(convView);
    const { delayMs, escalate } = _nextConversationTransientRetryState(sessionId, {
      retryAfterMs: page.retryAfterMs,
    });
    _armConversationTransientRetry(sessionId, convView, delayMs);
    _presentConversationLoadingState(sessionId, convView, hadContent
      ? { requestPhase: 'refreshing', retryAt: Date.now() + delayMs, serverCatchingUp: escalate }
      : { retryAt: Date.now() + delayMs, serverCatchingUp: escalate },
    () => _primeConversationView(sessionId, convView, { force: true, fresh: true }));
    return true;
  }
  _resetConversationTransientRetry(sessionId);
  _rememberConversationImportState(convView, page);
  const mergeResult = options.renderWindow
    ? { renderWindow: options.renderWindow, controller: _conversationController(sessionId, convView) }
    : (options.detached
      ? { renderWindow: null, controller: _conversationController(sessionId, convView), detached: true }
      : _mergeConversationTimelinePage(sessionId, page, convView));
  // The reader is detached from the tail, so the controller declined this tail page (the chip
  // and the newer lane carry the news). Nothing is projected and nothing is remembered as rendered.
  if (mergeResult.detached) {
    _removeConversationState(convView); // a stale error/loading node must not outlive a detached prime
    _setConversationSyncing(convView, false);
    _presentConversationLoadingState(sessionId, convView, { justSynced: true });
    _recheckConversationNewer(sessionId, convView);
    return true;
  }
  const windowTurnCount = mergeResult.renderWindow?.turns?.length || 0;
  if (!_conversationViewIsVisible(sessionId, convView)) {
    if (!_conversationReconcileBudgetEnabled()) {
      const legacyPending = _streamState._pendingConversationPages.get(sessionId);
      if (!legacyPending || token >= legacyPending.token) {
        _streamState._pendingConversationPages.set(sessionId, { convView, page, token });
      }
      return true;
    }
    const incomingHwm = _normalizeConversationRowHwm(page);
    _rememberConversationPageHwm(convView, page);
    // Hidden views retain freshness state but do not acquire DOM ownership. The
    // pending page is projected when the view becomes visible again.
    if (convView.dataset) {
      convView.dataset.syncing = _conversationPageSyncing(page) ? '1' : '0';
    }
    const pending = _streamState._pendingConversationPages.get(sessionId);
    if (!pending || token >= pending.token) {
      _streamState._pendingConversationPages.set(sessionId, {
        convView,
        page,
        token,
        incomingHwm,
      });
    }
    return true;
  }
  const incomingHwm = _normalizeConversationRowHwm(page);
  const currentHwm = _conversationRowHwmFromView(convView);
  if (incomingHwm && currentHwm && _conversationRowHwmBehind(incomingHwm, currentHwm)) {
    _setConversationSyncing(convView, _conversationPageSyncing(page));
    return true;
  }
  _conversationController(sessionId, convView)?.cancelRefresh();
  // Keep refresh/catch-up chrome visible through chunked projection. The committed
  // page state below replaces it only after reconciliation has finished.
  _syncPromptNavFromConversationMessages(sessionId, page);
  let rendered;
  if (mergeResult.renderWindow && mergeResult.controller) {
    const projection = await mergeResult.controller.waitForProjection(mergeResult.renderWindow.revision);
    rendered = projection?.committed === true;
  } else {
    rendered = await _renderConversationWindowTurns(sessionId, convView, page.turns, {
      isCurrent: () => _conversationRenderCurrent(sessionId, token, convView),
    });
  }
  if (!rendered) return false;
  if (windowTurnCount === 0 && page?.coverage?.authoritative === true) {
    if (_conversationLoadingApi?.isLiveConversationStatus?.(_conversationEffectiveStatus(sessionId))) _presentConversationLoadingState(sessionId, convView, { live: true }); else if (_conversationEffectiveStatus(sessionId) === 'exited') _renderConversationState(convView, 'This session ended before any messages were recorded.'); else _renderConversationState(convView, 'No transcript messages found for this session.'); // An ended empty session is not a broken load; an unknown one keeps the historical copy
  } else if (windowTurnCount === 0) {
    // Defensive: a zero-message page that is neither marked transient nor proven
    // authoritative must not silently render as "no messages" either — the law
    // is that only coverage.authoritative === true may render that copy.
    const { delayMs, escalate } = _nextConversationTransientRetryState(sessionId, {
      retryAfterMs: page?.retryAfterMs,
    });
    _armConversationTransientRetry(sessionId, convView, delayMs);
    _presentConversationLoadingState(sessionId, convView, {
      retryAt: Date.now() + delayMs, serverCatchingUp: escalate,
    }, () => _primeConversationView(sessionId, convView, { force: true, fresh: true }));
  } else {
    _removeConversationState(convView);
    _renderConversationStoreEmptyState(convView, page);
  }
  _rememberConversationPageHwm(convView, page);
  const timelineDiagnostics = _conversationTimelineDiagnostics(sessionId);
  if (timelineDiagnostics && convView.dataset) {
    convView.dataset.timelineCount = String(timelineDiagnostics.projectedRecordsLastRender);
    convView.dataset.timelineProvisional = String(timelineDiagnostics.provisionalCount);
    convView.dataset.timelineCoverage = String(page.coverage?.kind || 'turns');
  }
  // A v4 row has no parentUuid: history is marked seen by row id when its turn is minted
  // (_markConversationTurnSeen), so this set starts empty for the Review-shaped live path.
  _streamState._parentUuidSeen.set(sessionId, _createBoundedSeenSet(STREAM_SEEN_SET_LIMIT));
  // The before-gap element is the noninteractive history sentinel. Normal
  // pagination never exposes a manual control; only a failed automatic load
  // adds an explicit retry button in the status slot.
  _updateOlderHistoryAvailability(sessionId, convView);
  // The lane is minted at prime, but a surface re-created between prime and delivery (tab switch,
  // generation reset) would otherwise have no lane until the next activation. Minting is
  // idempotent per surface instance; recheck() then consumes the retained sentinel intersection
  // (a short page leaves the sentinel inside the runway and the observer never re-fires).
  if (mergeResult.controller?.hasOlder()) {
    const lane = _conversationOlderLane(sessionId, convView);
    lane?.recheck();
  }
  _recheckConversationNewer(sessionId, convView);
  const coordinator = _getRenderCoordinator(sessionId, convView);
  _refreshCoordinatorRenderedTurns(coordinator, convView);
  const recovery = page.recoveryState || null;
  const recoveryLag = Number(recovery?.backfillLagBytes ?? page.dbBackfillLagBytes ?? 0);
  if (recoveryLag > 0 && (recovery?.backfill === 'gated' || recovery?.backfill === 'parked')) {
    const lagMb = Math.max(1, Math.ceil(recoveryLag / (1024 * 1024)));
    _setConversationHistoryBanner(convView, 'paused', {
      message: `History import is paused (system under load) - newest turns still arrive live. ${lagMb} MB remains.`,
    });
  } else if (Number(page.dbBackfillLagBytes || recoveryLag || 0) > 0) {
    _presentConversationLoadingState(sessionId, convView, { backfilling: true });
  } else if (_conversationPageSyncing(page)) {
    _presentConversationLoadingState(sessionId, convView, {
      catchingUp: true,
      pendingEvents: Number(page.dbPendingEvents || 0),
    });
  } else if (convView.dataset) {
    delete convView.dataset.backfillBannerDismissed;
    delete convView.dataset.historyBannerDismissed; // a synced page ends the delay episode
    _presentConversationLoadingState(sessionId, convView, { justSynced: true, live: windowTurnCount === 0 && _conversationLoadingApi?.isLiveConversationStatus?.(_conversationEffectiveStatus(sessionId)) });
  }
  _setConversationSyncing(convView, _conversationPageSyncing(page));
  _renderConversationFreshnessBadge(sessionId, convView, page);
  _scheduleConversationPromptJumpUpdate(sessionId, convView);
  return true;
}

async function _applyPendingConversationPage(sessionId, convView) {
  const pending = _streamState._pendingConversationPages.get(sessionId);
  if (!pending || pending.convView !== convView || !_conversationViewIsVisible(sessionId, convView)) return false;
  _streamState._pendingConversationPages.delete(sessionId);
  return _applyConversationPage(sessionId, convView, pending.page, pending.token);
}

// When a primed conversation page is served STALE (catchingUp:true — the durable importer
// is behind, so the newest message / a turn's final summary is missing), the server has
// already queued a background catch-up import. The PRIMARY freshness signal is now the
// server's `conversation-updated` push (fired when the durable store advances), which
// kicks the pending catch-up fetch immediately; this timed ladder is the FALLBACK for
// imports the push doesn't cover (the polling reconciler), so its first delay is raised.
// Off with window._ctmConversationCatchUpPoll === false.
const _CONVERSATION_CATCHUP_DELAYS_MS = [3000, 4500, 6000, 8000, 10000];
if (typeof window !== 'undefined') {
  window.CTMConversationFreshness = Object.freeze({
    catchUpDelaysMs: () => _CONVERSATION_CATCHUP_DELAYS_MS.slice(),
    pageNeedsRefresh: _conversationPageNeedsRefresh,
    pageSyncing: _conversationPageSyncing,
  });
}
function _conversationCatchUpDelay(page, attempt) {
  if (page?.recoveryState?.backfill === 'gated') return 30_000;
  return _CONVERSATION_CATCHUP_DELAYS_MS[Math.max(0, Number(attempt) || 0)];
}
const _conversationCatchUps = new Map(); // sessionId → { timer, convView, token, attempt, running }
function _conversationCatchUpEnabled() {
  return !(typeof window !== 'undefined' && window._ctmConversationCatchUpPoll === false);
}
function _cancelConversationCatchUp(sessionId, token, convView) {
  const pending = _conversationCatchUps.get(sessionId);
  if (pending) {
    if (token !== undefined && pending.token !== token) return;
    if (convView !== undefined && pending.convView !== convView) return;
    if (pending.timer) clearTimeout(pending.timer);
    _conversationCatchUps.delete(sessionId);
  }
}

async function _runConversationCatchUpFetchLegacy(sessionId, convView, token, attempt) {
  const pending = _conversationCatchUps.get(sessionId);
  if (pending && pending.running) return;
  _conversationCatchUps.set(sessionId, { timer: null, convView, token, attempt, running: true });
  _setConversationSyncing(convView, pending?.page ? _conversationPageSyncing(pending.page) : true);
  try {
    if (!_conversationRenderCurrent(sessionId, token, convView)) {
      _cancelConversationCatchUp(sessionId, token, convView);
      return;
    }
    let page = null;
    try {
      page = await _fetchConversationPage(sessionId, { fresh: true });
    } catch {
      _scheduleConversationCatchUpLegacy(
        sessionId,
        convView,
        token,
        attempt + 1,
        pending?.page,
      );
      return;
    }
    if (!_conversationRenderCurrent(sessionId, token, convView)) {
      _cancelConversationCatchUp(sessionId);
      return;
    }
    const hasMessages = !!(page && Array.isArray(page.turns) && page.turns.length > 0);
    if (hasMessages) {
      const rendered = await _applyConversationPage(sessionId, convView, page, token);
      // A superseded render is NOT a delivered one. Returning here without re-arming
      // strands the view on the DOM it already had: no timer, and no catch-up entry for
      // the push / visibility paths to revive, so the tab stays stale until the user
      // clicks Retry. Re-arm unless a newer owner has taken the view over.
      if (!rendered) {
        if (_conversationRenderCurrent(sessionId, token, convView)) {
          _scheduleConversationCatchUpLegacy(sessionId, convView, token, attempt + 1, page);
        }
        return;
      }
    }
    if (_conversationPageNeedsRefresh(page) || !hasMessages) {
      _scheduleConversationCatchUpLegacy(sessionId, convView, token, attempt + 1, page);
      return;
    }
    _cancelConversationCatchUp(sessionId, token, convView);
  } finally {
    const current = _conversationCatchUps.get(sessionId);
    if (current && current.running) current.running = false;
  }
}

async function _runConversationCatchUpFetch(sessionId, convView, token, attempt) {
  if (!_conversationReconcileBudgetEnabled()) {
    return _runConversationCatchUpFetchLegacy(sessionId, convView, token, attempt);
  }
  const pending = _conversationCatchUps.get(sessionId);
  if (pending && pending.running) return; // one fetch at a time; latest state wins
  const requestedHwm = _normalizeConversationRowHwm(pending?.requestedHwm);
  const freshnessTrigger = String(pending?.freshnessTrigger || '');
  _conversationCatchUps.set(sessionId, {
    timer: null,
    convView,
    token,
    attempt,
    running: true,
    requestedHwm,
    freshnessTrigger,
  });
  _setConversationSyncing(convView, pending?.page ? _conversationPageSyncing(pending.page) : true);
  _presentConversationLoadingState(sessionId, convView, { catchingUp: true });
  try {
    if (!_conversationRenderCurrent(sessionId, token, convView)) { _cancelConversationCatchUp(sessionId, token, convView); return; }
    let page = null;
    let pageRequest = null;
    try {
      const controller = _conversationController(sessionId, convView);
      const projectionAnchor = _syncConversationControllerAnchor(controller, convView);
      pageRequest = controller
        ? await controller.requestPage('latest', {
          fresh: true,
          replace: true,
          projectionAnchor,
          freshnessTrigger,
        })
        : null;
      if (pageRequest?.reason === 'generation-mismatch' && controller) {
        pageRequest = await _reprimeConversationDetachedAnchor(controller, pageRequest, projectionAnchor);
      }
      if (_conversationRequestSuperseded(pageRequest)) {
        _cancelConversationCatchUp(sessionId, token, convView);
        return;
      }
      page = pageRequest?.sourcePage || await _fetchConversationPage(sessionId, { fresh: true });
    }
    catch {
      // Preserve the last recovery state across a transient fetch failure. Dropping it here
      // would put a gated import back on the fast ladder until the next successful response.
      _scheduleConversationCatchUp(
        sessionId,
        convView,
        token,
        attempt + 1,
        pending?.page,
        requestedHwm,
      );
      return;
    }
    if (!_conversationRenderCurrent(sessionId, token, convView)) { _cancelConversationCatchUp(sessionId); return; }
    const hasMessages = !!(page && Array.isArray(page.turns) && page.turns.length > 0);
    if (hasMessages) {
      const rendered = await _applyConversationPage(sessionId, convView, page, token, {
        renderWindow: pageRequest?.renderWindow,
        detached: pageRequest?.detached === true,
      });
      // A superseded render is NOT a delivered one — see the legacy path above. Re-arm
      // unless a newer owner has taken the view over.
      if (!rendered) {
        if (_conversationRenderCurrent(sessionId, token, convView)) {
          _scheduleConversationCatchUp(
            sessionId,
            convView,
            token,
            attempt + 1,
            page,
            _mergeConversationRowHwm(
              requestedHwm,
              _conversationCatchUps.get(sessionId)?.requestedHwm,
            ),
          );
        }
        return;
      }
    }
    // Still behind, or an empty body — keep polling within the bounded budget.
    const latestRequestedHwm = _mergeConversationRowHwm(
      requestedHwm,
      _conversationCatchUps.get(sessionId)?.requestedHwm,
    );
    const fetchedHwm = _normalizeConversationRowHwm(page);
    const behindRequestedHwm = !!(
      latestRequestedHwm
      && _conversationRowHwmBehind(fetchedHwm, latestRequestedHwm)
    );
    if (_conversationPageNeedsRefresh(page) || !hasMessages || behindRequestedHwm) {
      _scheduleConversationCatchUp(
        sessionId,
        convView,
        token,
        attempt + 1,
        page,
        latestRequestedHwm,
      );
      return;
    }
    // Fresh page already rendered above — clear the catch-up entry.
    _cancelConversationCatchUp(sessionId, token, convView);
  } finally {
    const cur = _conversationCatchUps.get(sessionId);
    if (cur && cur.running) cur.running = false;
  }
}

function _scheduleConversationCatchUpLegacy(sessionId, convView, token, attempt, page) {
  if (!_conversationCatchUpEnabled()) return;
  if (!_conversationRenderCurrent(sessionId, token, convView)) {
    _cancelConversationCatchUp(sessionId);
    return;
  }
  _setConversationSyncing(convView, page ? _conversationPageSyncing(page) : true);
  if (page?.recoveryState?.backfill === 'gated') {
    const delay = _conversationCatchUpDelay(page, attempt);
    const timer = setTimeout(() => {
      _runConversationCatchUpFetch(sessionId, convView, token, attempt);
    }, delay);
    _conversationCatchUps.set(sessionId, {
      timer,
      convView,
      token,
      attempt,
      running: false,
      page,
    });
    return;
  }
  if (attempt >= _CONVERSATION_CATCHUP_DELAYS_MS.length) {
    const timer = setTimeout(() => {
      _runConversationCatchUpFetchLegacy(sessionId, convView, token, attempt);
    }, 60_000);
    timer.unref?.();
    _renderConversationFreshnessBadge(sessionId, convView, page);
    _conversationCatchUps.set(sessionId, {
      timer,
      convView,
      token,
      attempt,
      running: false,
      page,
    });
    return;
  }
  const delay = _conversationCatchUpDelay(page, attempt);
  const timer = setTimeout(() => {
    _runConversationCatchUpFetch(sessionId, convView, token, attempt);
  }, delay);
  _conversationCatchUps.set(sessionId, {
    timer,
    convView,
    token,
    attempt,
    running: false,
    page,
  });
}

function _scheduleConversationCatchUp(sessionId, convView, token, attempt, page, requestedHwm) {
  if (!_conversationReconcileBudgetEnabled()) {
    return _scheduleConversationCatchUpLegacy(sessionId, convView, token, attempt, page);
  }
  if (!_conversationCatchUpEnabled()) return;
  if (!_conversationRenderCurrent(sessionId, token, convView)) { _cancelConversationCatchUp(sessionId); return; }
  const pending = _conversationCatchUps.get(sessionId);
  const freshnessTrigger = String(pending?.freshnessTrigger || '');
  const mergedRequestedHwm = _mergeConversationRowHwm(
    pending?.requestedHwm,
    requestedHwm,
  );
  let delay;
  let loadingInput;
  let stalled = false;
  if (page?.recoveryState?.backfill === 'gated') {
    delay = _conversationCatchUpDelay(page, attempt);
    loadingInput = { retryAt: Date.now() + delay };
  } else if (attempt >= _CONVERSATION_CATCHUP_DELAYS_MS.length) {
    // Keep a low-frequency safety poll after the fast ladder. Push remains the primary wake-up,
    // but a missed publication cannot park a visible stale tab indefinitely.
    delay = 60_000;
    loadingInput = { stalled: true };
    stalled = true;
  } else {
    delay = _conversationCatchUpDelay(page, attempt);
    loadingInput = { retryAt: Date.now() + delay };
  }
  const timer = setTimeout(() => { _runConversationCatchUpFetch(sessionId, convView, token, attempt); }, delay);
  if (stalled) timer.unref?.();
  _conversationCatchUps.set(sessionId, {
    timer,
    convView,
    token,
    attempt,
    running: false,
    page,
    requestedHwm: mergedRequestedHwm,
    freshnessTrigger,
  });
  try {
    _setConversationSyncing(convView, page ? _conversationPageSyncing(page) : true);
    _presentConversationLoadingState(sessionId, convView, loadingInput,
      () => _kickConversationCatchUp(sessionId, requestedHwm || page));
    if (stalled) _renderConversationFreshnessBadge(sessionId, convView, page);
  } catch (error) {
    _reportClientError('conversation-catch-up-status', error, { sessionId, attempt });
  }
}
// Server push: the durable conversation store advanced. If a catch-up entry exists for this
// session — an armed ladder OR a parked (exhausted-but-still-stale) one — fetch NOW. If no
// entry exists, compare the pushed durable row HWM with what this view rendered; refetch only
// when the view is behind.
function _kickConversationCatchUpLegacy(sessionId, msg) {
  if (!_conversationCatchUpEnabled()) return;
  const pending = _conversationCatchUps.get(sessionId);
  if (pending) {
    if (pending.running) return;
    if (pending.timer) {
      clearTimeout(pending.timer);
      pending.timer = null;
    }
    _runConversationCatchUpFetch(sessionId, pending.convView, pending.token, pending.attempt);
    return;
  }
  if (typeof document === 'undefined') return;
  const convView = document.querySelector(
    `.conversation-view[data-session-id="${CSS.escape(sessionId)}"]`,
  );
  if (!convView) return;
  const incoming = _normalizeConversationRowHwm(msg);
  if (!_conversationRowHwmBehind(_conversationRowHwmFromView(convView), incoming)) return;
  _setConversationSyncing(convView, true);
  _primeConversationViewHandled(sessionId, convView, {
    force: true,
    fresh: true,
    requestedHwm: incoming,
  });
}

function _kickConversationCatchUp(sessionId, msg) {
  if (!_conversationReconcileBudgetEnabled()) {
    return _kickConversationCatchUpLegacy(sessionId, msg);
  }
  if (!_conversationCatchUpEnabled()) return;
  if (typeof document === 'undefined') return;
  const freshnessTrigger = msg?.type === 'conversation-updated'
    ? 'conversation-updated'
    : String(msg?.reason || 'push');
  const incoming = _normalizeConversationRowHwm(msg);
  const hidden = document.hidden === true
    || (document.visibilityState && document.visibilityState !== 'visible');
  if (hidden) {
    const retained = _streamState._pendingConversationCatchUpHwm.get(sessionId);
    const hiddenPending = _conversationCatchUps.get(sessionId);
    const requestedHwm = _mergeConversationRowHwm(
      hiddenPending?.requestedHwm,
      retained,
      incoming,
    );
    if (requestedHwm) {
      _streamState._pendingConversationCatchUpHwm.set(sessionId, requestedHwm);
      if (hiddenPending) hiddenPending.requestedHwm = requestedHwm;
      if (hiddenPending) hiddenPending.freshnessTrigger = freshnessTrigger;
    }
    let hiddenView = hiddenPending?.convView || null;
    if (!hiddenView) {
      hiddenView = document.querySelector(`.conversation-view[data-session-id="${CSS.escape(sessionId)}"]`);
    }
    if (hiddenView) _setConversationSyncing(hiddenView, true);
    return;
  }
  const retainedIncoming = _streamState._pendingConversationCatchUpHwm.get(sessionId);
  const pending = _conversationCatchUps.get(sessionId);
  const requestedHwm = _mergeConversationRowHwm(
    pending?.requestedHwm,
    retainedIncoming,
    incoming,
  );
  if (pending) {
    pending.requestedHwm = requestedHwm;
    pending.freshnessTrigger = freshnessTrigger;
    _streamState._pendingConversationCatchUpHwm.delete(sessionId);
    if (pending.running) return;
    if (pending.timer) { clearTimeout(pending.timer); pending.timer = null; }
    _runConversationCatchUpFetch(sessionId, pending.convView, pending.token, pending.attempt);
    return;
  }
  const convView = document.querySelector(`.conversation-view[data-session-id="${CSS.escape(sessionId)}"]`);
  if (!convView) return;
  if (!retainedIncoming
    && !_conversationRowHwmBehind(_conversationRowHwmFromView(convView), requestedHwm)) return;
  _setConversationSyncing(convView, true);
  _primeConversationViewHandled(sessionId, convView, {
    force: true,
    fresh: true,
    requestedHwm,
    freshnessTrigger,
  });
}

function _resumeConversationFreshnessOnVisibleLegacy() {
  if (typeof document === 'undefined') return;
  if (document.visibilityState && document.visibilityState !== 'visible') return;
  if (typeof window !== 'undefined' && window.__ctmAwayWakeActive) return;
  const handled = new Set();
  for (const [sessionId, pending] of _conversationCatchUps.entries()) {
    if (!pending || pending.running) continue;
    handled.add(sessionId);
    if (pending.attempt >= _CONVERSATION_CATCHUP_DELAYS_MS.length) {
      _setConversationSyncing(pending.convView, true);
      _primeConversationViewHandled(sessionId, pending.convView, { force: true, fresh: true });
    } else {
      _kickConversationCatchUp(sessionId, { reason: 'visibility' });
    }
  }
  const views = document.querySelectorAll('.conversation-view[data-session-id][data-syncing="1"]');
  for (const convView of views) {
    const sessionId = convView.dataset?.sessionId || '';
    if (sessionId && !handled.has(sessionId) && !_conversationCatchUps.has(sessionId)) {
      _primeConversationViewHandled(sessionId, convView, { force: true, fresh: true });
    }
  }
}

function _resumeConversationFreshnessOnVisible(skipSessions = new Set()) {
  if (!_conversationReconcileBudgetEnabled()) {
    return _resumeConversationFreshnessOnVisibleLegacy();
  }
  if (typeof document === 'undefined') return;
  if (document.visibilityState && document.visibilityState !== 'visible') return;
  // Away-wake staging refreshes only the visible view after the active terminal is
  // interactive. Running this all-view loop in parallel recreates the wake LoAF.
  if (typeof window !== 'undefined' && window.__ctmAwayWakeActive) return;
  const handled = new Set();
  for (const [sessionId, requestedHwm] of _streamState._pendingConversationCatchUpHwm.entries()) {
    if (skipSessions.has(sessionId)) continue;
    handled.add(sessionId);
    _kickConversationCatchUp(sessionId, requestedHwm || { reason: 'visibility' });
  }
  for (const [sessionId, pending] of _conversationCatchUps.entries()) {
    if (skipSessions.has(sessionId)) continue;
    if (!pending || pending.running) continue;
    handled.add(sessionId);
    if (pending.attempt >= _CONVERSATION_CATCHUP_DELAYS_MS.length) {
      _setConversationSyncing(pending.convView, true);
      _primeConversationViewHandled(sessionId, pending.convView, {
        force: true,
        fresh: true,
        requestedHwm: pending.requestedHwm,
      });
    } else {
      _kickConversationCatchUp(sessionId, { reason: 'visibility' });
    }
  }
  const views = document.querySelectorAll('.conversation-view[data-session-id][data-syncing="1"]');
  for (const convView of views) {
    const sessionId = convView.dataset?.sessionId || '';
    if (sessionId && !skipSessions.has(sessionId)
        && !handled.has(sessionId) && !_conversationCatchUps.has(sessionId)) {
      _primeConversationViewHandled(sessionId, convView, { force: true, fresh: true });
    }
  }
}

function _resumeConversationFreshnessOnReconnect(reason) {
  if (typeof document === 'undefined') return;
  if (document.visibilityState && document.visibilityState !== 'visible') return;
  let sessionId = '';
  try {
    sessionId = (typeof state !== 'undefined' && state && state.activeTab) ? String(state.activeTab || '') : '';
  } catch { /* expected: reconnect may run before the desktop state global is initialized */ }
  let convView = null;
  if (sessionId) {
    convView = document.querySelector(`.conversation-view[data-session-id="${CSS.escape(sessionId)}"]`);
  }
  if (!convView) {
    convView = document.querySelector('.session.active .conversation-view[data-session-id], .conversation-view[data-session-id][data-syncing="1"]');
    sessionId = convView?.dataset?.sessionId || '';
  }
  if (!sessionId || !convView) return;
  const pending = _conversationCatchUps.get(sessionId);
  if (pending && !pending.running) {
    if (pending.attempt >= _CONVERSATION_CATCHUP_DELAYS_MS.length) {
      _setConversationSyncing(pending.convView || convView, true);
      _primeConversationViewHandled(sessionId, pending.convView || convView, {
        force: true,
        fresh: true,
        freshnessTrigger: 'reconnect',
      });
    } else {
      _kickConversationCatchUp(sessionId, { reason: reason || 'reconnect' });
    }
    return;
  }
  _setConversationSyncing(convView, true);
  _primeConversationViewHandled(sessionId, convView, {
    force: true,
    fresh: true,
    freshnessTrigger: 'reconnect',
  });
}

function _handleConversationDocumentVisibilityChange() {
  if (typeof document === 'undefined') return;
  const hidden = document.hidden === true
    || (document.visibilityState && document.visibilityState !== 'visible');
  if (hidden) {
    _streamState._conversationControllers?.suspendAll?.('document-hidden');
    return;
  }
  const controllerOwnedRefreshes = new Set();
  const surfaces = new Map([
    ..._streamState._primedTarget.entries(),
    ..._streamState._primingTarget.entries(),
  ]);
  for (const item of _streamState._conversationControllers?.diagnostics?.().controllers || []) {
    const sessionId = String(item?.sessionId || '');
    if (!sessionId || surfaces.has(sessionId)) continue;
    const convView = document.querySelector(
      `.conversation-view[data-session-id="${CSS.escape(sessionId)}"]`,
    );
    if (convView) surfaces.set(sessionId, convView);
  }
  for (const [sessionId, convView] of surfaces) {
    if (controllerOwnedRefreshes.has(sessionId)) continue;
    if (!_conversationSurfaceIsVisible(sessionId, convView)) continue;
    const existing = (_streamState._conversationControllers?.diagnostics?.().controllers || [])
      .find(item => item.sessionId === sessionId);
    if (existing?.lifecycle === 'suspended') {
      _streamState._conversationControllers.resume(
        sessionId,
        _ensureConversationWindowStructure(convView),
      );
      const resumed = (_streamState._conversationControllers.diagnostics().controllers || [])
        .find(item => item.sessionId === sessionId);
      if (resumed?.refreshDebt) controllerOwnedRefreshes.add(sessionId);
    }
  }
  _resumeConversationFreshnessOnVisible(controllerOwnedRefreshes);
}

if (typeof document !== 'undefined' && !document._ctmConversationFreshnessVisibilityHook) {
  document._ctmConversationFreshnessVisibilityHook = true;
  document.addEventListener('visibilitychange', _handleConversationDocumentVisibilityChange);
}

async function _primeConversationView(sessionId, convView, opts) {
  opts = opts || {};
  const conversationController = _conversationController(sessionId, convView);
  if (!_conversationSurfaceIsVisible(sessionId, convView)) {
    const documentHidden = typeof document !== 'undefined' && (
      document.hidden === true
      || (document.visibilityState && document.visibilityState !== 'visible')
    );
    conversationController?.suspend('surface-hidden');
    conversationController?.scheduleRefresh({
      reason: documentHidden ? 'document-hidden' : 'surface-hidden',
      retryAfterMs: Number(opts.retryAfterMs) || 0,
    });
    return;
  }
  if (!opts.force
    && _streamState._primed.get(sessionId)
    && _streamState._primedTarget.get(sessionId) === convView
    && _conversationViewHasRenderableContent(convView)) {
    return;
  }
  const inflight = _streamState._priming.get(sessionId);
  if (!opts.force && inflight && _streamState._primingTarget.get(sessionId) === convView) return inflight;

  const reconcileBudgetEnabled = _conversationReconcileBudgetEnabled();
  const ownsRequestedHwm = reconcileBudgetEnabled
    ? _mergeConversationRowHwm(
      _conversationCatchUps.get(sessionId)?.requestedHwm,
      _streamState._pendingConversationCatchUpHwm.get(sessionId),
      opts.requestedHwm,
    )
    : null;
  conversationController?.cancelRefresh();
  const token = _nextPrimeToken(sessionId);
  _cancelConversationCatchUp(sessionId); // a new prime supersedes any in-flight catch-up poll
  _streamState._primed.delete(sessionId);
  _streamState._primedTarget.delete(sessionId);
  _streamState._messageFingerprintSeen.delete(sessionId);
  _streamState._pendingConversationPages.delete(sessionId);
  if (reconcileBudgetEnabled && ownsRequestedHwm) {
    _conversationCatchUps.set(sessionId, {
      timer: null,
      convView,
      token,
      attempt: 0,
      running: true,
      requestedHwm: ownsRequestedHwm,
    });
    _streamState._pendingConversationCatchUpHwm.delete(sessionId);
  }
  _setConversationBusy(convView, true);
  _armConversationBlankBeacon(sessionId, convView);
  if (convView.dataset) convView.dataset.primePhase = 'fetching';
  const hadRenderableContent = _conversationViewHasTranscriptContent(convView);
  if (conversationController?.diagnostics().lifecycle === 'created') {
    conversationController.activate(_ensureConversationWindowStructure(convView));
  } else {
    conversationController?.resume(_ensureConversationWindowStructure(convView));
  }
  _conversationOlderLane(sessionId, convView);
  if (!hadRenderableContent) {
    _renderConversationLoading(convView);
  } else {
    _presentConversationLoadingState(sessionId, convView, { requestPhase: 'refreshing' });
  }

  const promise = (async () => {
    try {
      let pageRequest = null;
      const projectionAnchor = _syncConversationControllerAnchor(conversationController, convView);
      const page = conversationController
        ? ((pageRequest = await conversationController.requestPage('latest', {
          fresh: !!opts.fresh,
          replace: true,
          projectionAnchor,
          freshnessTrigger: String(opts.freshnessTrigger || ''),
          outline: true,
        }))?.sourcePage || null)
        : await _fetchConversationPage(sessionId, { fresh: !!opts.fresh, outline: true });
      if (!_primeCanCommit(sessionId, token, convView)) return;
      // A served page of another generation never replaces the window the reader is on.
      if (pageRequest?.reason === 'generation-mismatch' && conversationController) {
        pageRequest = await _reprimeConversationDetachedAnchor(conversationController, pageRequest, projectionAnchor);
        page = pageRequest?.sourcePage || null;
        if (!_primeCanCommit(sessionId, token, convView)) return;
      }
      // An aborted / superseded request (a jump or the Latest chip replaced the window under
      // this prime) is not an error: the jump owns the view, so nothing changes here.
      if (_conversationRequestSuperseded(pageRequest)) return;
      if (page?.outline) _setConversationOutline(convView, page.outline);
      if (convView.dataset) convView.dataset.primePhase = 'projecting';
      if (!page) {
        _renderConversationState(convView, 'Transcript unavailable for this session.', 'error');
        if (ownsRequestedHwm) {
          _scheduleConversationCatchUp(
            sessionId,
            convView,
            token,
            0,
            null,
            _mergeConversationRowHwm(
              ownsRequestedHwm,
              _conversationCatchUps.get(sessionId)?.requestedHwm,
            ),
          );
        }
        return;
      }
      // The Conversation tab serves from the DB only; if the importer is behind, the page
      // is stale (catchingUp) and the newest message — a turn's final summary — may be
      // missing. The server queued a catch-up; poll until it serves fresh, then re-render.
      const fetchedHwm = _normalizeConversationRowHwm(page);
      const requestedHwm = reconcileBudgetEnabled
        ? _mergeConversationRowHwm(
          ownsRequestedHwm,
          _conversationCatchUps.get(sessionId)?.requestedHwm,
        )
        : _normalizeConversationRowHwm(opts.requestedHwm);
      const rendered = await _applyConversationPage(sessionId, convView, page, token, {
        renderWindow: pageRequest?.renderWindow,
        detached: pageRequest?.detached === true,
      });
      if (convView.dataset) convView.dataset.primePhase = rendered ? 'committed' : 'superseded';
      // A superseded render is NOT a delivered one. This is the terminal case: on the
      // prime path no catch-up entry exists yet, so returning here leaves the session
      // with no timer, no pending entry and no push handler — the view keeps whatever
      // DOM it had, indefinitely. Arm the ladder unless a newer prime owns the view.
      if (!rendered) {
        if (_primeStillCurrent(sessionId, token, convView)) {
          _setConversationSyncing(convView, true);
          _scheduleConversationCatchUp(sessionId, convView, token, 0, page, requestedHwm);
        }
        return;
      }
      if (page?.transient) {
        // The transient-retry ladder armed inside _applyConversationPage already owns
        // re-fetching this session; the general catch-up poller must not also schedule
        // itself here, or the surface would carry two competing retry timers.
      } else if (_conversationPageNeedsRefresh(page)
          || (requestedHwm && _conversationRowHwmBehind(fetchedHwm, requestedHwm))) {
        _setConversationSyncing(convView, _conversationPageSyncing(page));
        _scheduleConversationCatchUp(sessionId, convView, token, 0, page, requestedHwm);
      } else if (requestedHwm) {
        _cancelConversationCatchUp(sessionId, token, convView);
      }
    } catch (error) {
      if (_primeCanCommit(sessionId, token, convView)) {
        _handleConversationPrimeFailure(sessionId, token, convView, error);
        const requestedHwm = _mergeConversationRowHwm(
          ownsRequestedHwm,
          _conversationCatchUps.get(sessionId)?.requestedHwm,
        );
        if (requestedHwm) {
          _scheduleConversationCatchUp(sessionId, convView, token, 0, null, requestedHwm);
        }
        if (error?.code === 'CTM_CONVERSATION_HISTORY_DEFERRED') {
          // The reader refused with its reason; the module decides what the panel says — a live session whose reader has no canonical row yet is "waiting for the first message".
          const deferred = _presentConversationLoadingState(sessionId, convView, {
            live: _conversationLoadingApi?.isLiveConversationStatus?.(_conversationEffectiveStatus(sessionId)),
            transientReason: error.reason,
          });
          if (deferred.state !== 'awaiting-first-message') _setConversationHistoryBanner(convView, 'loading', { message: 'Loading history...' });
          conversationController?.scheduleRefresh({ reason: 'history-deferred', retryAfterMs: error.retryAfterMs });
        } else {
          if (!hadRenderableContent) {
            _renderConversationState(convView, 'Transcript unavailable for this session.', 'error');
          }
          _presentConversationLoadingState(sessionId, convView, { error },
            () => _primeConversationView(sessionId, convView, { force: true, fresh: true }));
        }
      }
    }
    finally {
      if (!_primeStillCurrent(sessionId, token, convView)) return;
      if (!_conversationSurfaceIsVisible(sessionId, convView)) {
        _streamState._priming.delete(sessionId);
        _streamState._primingTarget.delete(sessionId);
        conversationController?.suspend('document-hidden');
        conversationController?.scheduleRefresh({ reason: 'document-hidden', retryAfterMs: 0 });
        return;
      }
      _setConversationBusy(convView, false);
      if (convView.dataset) convView.dataset.primePhase = 'idle';
      _streamState._primed.set(sessionId, true);
      _streamState._primedTarget.set(sessionId, convView);
      _streamState._priming.delete(sessionId);
      _streamState._primingTarget.delete(sessionId);
      // Replay any stream-events that arrived during the prime.
      const queue = _streamState._pendingEvents.get(sessionId);
      if (queue && queue.length) {
        const currentTimeline = _conversationTimelineDiagnostics(sessionId)?.timeline || null;
        for (const queued of queue) {
          const event = queued?.event || queued;
          _applyStreamEvent(sessionId, convView, event, {
            timeline: queued?.timeline || (currentTimeline?.identity != null ? currentTimeline : null),
          });
        }
        _streamState._pendingEvents.delete(sessionId);
      }
    }
  })();
  _streamState._priming.set(sessionId, promise);
  _streamState._primingTarget.set(sessionId, convView);
  return promise;
}

function _syncPromptNavFromConversationMessages(sessionId, page) {
  if (typeof window === 'undefined' || typeof window._ctmSyncPromptNavFromConversationMessages !== 'function') return;
  try {
    // Prompt navigation reads the human prompts of the page's turns (a flat list is all it needs).
    const prompts = (page?.turns || [])
      .filter(turn => turn?.prompt?.text)
      .map(turn => ({ role: 'user', kind: 'user_prompt', text: turn.prompt.text, timestamp: turn.prompt.createdAtMs }));
    window._ctmSyncPromptNavFromConversationMessages(sessionId, prompts, {
      partial: !!(page && page.hasOlder === true),
    });
  } catch (e) {
    try { console.warn('[stream-view] prompt nav sync failed:', e && e.message ? e.message : e); } catch {}
  }
}

function refreshStreamSubscriptionForSession(sessionId) {
  if (!sessionId || typeof document === 'undefined') return false;
  const convView = document.querySelector(`.conversation-view[data-session-id="${CSS.escape(sessionId)}"]`);
  const sessionContainer = document.querySelector(`.term-container[data-session-id="${CSS.escape(sessionId)}"]`);
  if (_streamState.activeView.get(sessionId) !== 'conversation' && !convView) return false;

  _resetPrimingState(sessionId);
  const socket = (typeof window !== 'undefined' && (window._ws || window.state?.ws))
    || (typeof state !== 'undefined' ? state.ws : null);
  if (socket && socket.readyState === 1) subscribeToStream(socket, sessionId);
  if (convView) {
    _getRootStreamStatusRuntime()?.refreshConversationPrompt(sessionId, sessionContainer);
    _primeConversationView(sessionId, convView, { force: true });
  }
  return true;
}

// Called when a session is destroyed / tab closes. Clears per-session
// priming state so a re-subscribe on the same session later starts clean.
function _resetPrimingState(sessionId) {
  _nextPrimeToken(sessionId);
  _cancelConversationCatchUp(sessionId);
  _streamState._primed.delete(sessionId);
  _streamState._primedTarget.delete(sessionId);
  _streamState._priming.delete(sessionId);
  _streamState._primingTarget.delete(sessionId);
  _streamState._pendingEvents.delete(sessionId);
  _streamState._parentUuidSeen.delete(sessionId);
  _streamState._messageFingerprintSeen.delete(sessionId);
  _streamState._pendingConversationPages.delete(sessionId);
  _streamState._pendingConversationWindows.delete(sessionId);
  if (_conversationReconcileBudgetEnabled()) {
    _streamState._pendingConversationCatchUpHwm.delete(sessionId);
  }
  const controller = _conversationTimelineDiagnostics(sessionId);
  if (controller) _streamState._conversationControllers?.dispose?.(sessionId, 'tab-destroyed');
  else _streamState._renderCoordinators.get(sessionId)?.dispose?.();
  _streamState._renderCoordinators.delete(sessionId);
}

// --- Tooltip hover binding ---

function _streamTooltipContains(parent, child) {
  if (!parent || !child) return false;
  if (typeof parent.contains === 'function') return parent.contains(child);
  for (let node = child; node; node = node.parentNode) {
    if (node === parent) return true;
  }
  return false;
}

function _streamTooltipClosestSessionItem(target, root) {
  let item = null;
  if (target && typeof target.closest === 'function') {
    item = target.closest('.session-item');
  } else {
    for (let node = target; node; node = node.parentNode) {
      const classes = String(node.className || '').split(/\s+/);
      if (classes.includes('session-item')) {
        item = node;
        break;
      }
    }
  }
  if (!item) return null;
  if (root && item !== root && !_streamTooltipContains(root, item)) return null;
  return item;
}

function _streamTooltipVisible() {
  const tooltip = _streamState.tooltipEl;
  return !!(tooltip && tooltip.style.display !== 'none');
}

function _clearPendingStreamTooltip(invalidateRequest) {
  if (_streamState.tooltipTimer) {
    clearTimeout(_streamState.tooltipTimer);
    _streamState.tooltipTimer = null;
  }
  _streamState._tooltipPendingSessionId = null;
  if (invalidateRequest) _streamState._tooltipReqId++;
}

function _scheduleStreamTooltip(item) {
  const id = item?.dataset?.sessionId;
  if (!id) return;
  if (_streamState._tooltipPendingSessionId === id) return;
  if (_streamState._tooltipActiveSessionId === id && _streamTooltipVisible()) return;
  _clearPendingStreamTooltip(true);
  _streamState._tooltipPendingSessionId = id;
  _streamState.tooltipTimer = setTimeout(() => {
    _streamState.tooltipTimer = null;
    _streamState._tooltipPendingSessionId = null;
    showStreamTooltip(id, item);
  }, 500);
}

function _handleStreamTooltipMouseOver(e, list) {
  const item = _streamTooltipClosestSessionItem(e.target, list);
  if (!item) return;
  if (e.relatedTarget && _streamTooltipContains(item, e.relatedTarget)) return;
  _scheduleStreamTooltip(item);
}

function _handleStreamTooltipMouseOut(e, list) {
  const item = _streamTooltipClosestSessionItem(e.target, list);
  if (!item) return;
  if (e.relatedTarget && _streamTooltipContains(item, e.relatedTarget)) return;
  const id = item?.dataset?.sessionId;
  if (_streamState._tooltipPendingSessionId === id) _clearPendingStreamTooltip(true);
}

function _handleStreamTooltipDocumentPointerDown(e) {
  const tooltip = _streamState.tooltipEl;
  if (!tooltip || !_streamTooltipVisible()) return;
  if (_streamTooltipContains(tooltip, e.target)) return;
  hideStreamTooltip();
}

function bindStreamTooltips() {
  const list = document.getElementById('session-list');
  if (!list) return;
  if (list.__streamTooltipBound) return;
  list.__streamTooltipBound = true;

  list.addEventListener('mouseover', (e) => _handleStreamTooltipMouseOver(e, list));
  list.addEventListener('mouseout', (e) => _handleStreamTooltipMouseOut(e, list));
  document.addEventListener('pointerdown', _handleStreamTooltipDocumentPointerDown, true);
}

// --- Init ---

function initStreamView() {
  initStreamTooltip();
  setTimeout(bindStreamTooltips, 1000);
}

// Skip DOM init when loaded under Node (unit tests) — tests install their
// own minimal document/fetch shim AFTER require, so a plain `typeof document`
// check would fire and schedule timers that leak into other tests' teardown.
const _isNode = typeof process !== 'undefined' && !!(process.versions && process.versions.node);
if (!_isNode && typeof document !== 'undefined' && typeof window !== 'undefined') {
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initStreamView);
  } else {
    initStreamView();
  }
}

// CommonJS export for Node unit tests. No-op in browser (module undefined).
if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    handleStreamMessage,
    _normalizeStreamEnvelope,
    _primeConversationView,
    _defaultSurfaceForBlockedSession,
    _renderConversationStoreEmptyState,
    _conversationViewHasRenderableContent,
    _applyStreamEvent,
    _messagesToEvents,
    _streamInitEvents,
    _markConversationEventSeen,
    _conversationEventAlreadySeen,
    _assignConversationRowId,
    _conversationRowByMessageId,
    _newestFinalAnswerRow,
    openFinalAnswerInConversation,
    applyStreamStatus,
    _resetPrimingState,
    _ctmStreamViewStringHash,
    _conversationEventFingerprint,
    refreshStreamSubscriptionForSession,
    _conversationLookupCandidates,
    _fetchConversationPage,
    _normalizeConversationPage,
    _conversationPageSyncing,
    _conversationCatchUpDelay,
    _normalizeConversationRowHwm,
    _mergeConversationRowHwm,
    _conversationRowHwmBehind,
    _conversationRowHwmFromView,
    _setConversationSyncing,
    _handleConversationPrimeFailure,
    _primeConversationViewHandled,
    _applyConversationPage,
    _scheduleConversationCatchUp,
    _kickConversationCatchUp,
    _resumeConversationFreshnessOnVisible,
    _handleConversationDocumentVisibilityChange,
    _resumeConversationFreshnessOnReconnect,
    _cancelConversationCatchUp,
    _conversationCatchUps,
    _renderConversationFreshnessBadge,
    _refreshConversationFreshnessBadges,
    _conversationFreshnessAgeText,
    _conversationTimelineDiagnostics,
    _conversationController,
    _renderConversationState,
    _renderConversationLoading,
    _hydrateConversationStoreRecord,
    conversationPromptNavGo,
    conversationPromptNavOwns,
    _jumpToConversationTurn,
    _jumpToConversationLatest,
    _showConversationNewerChip,
    _recheckConversationNewer,
    _setConversationOutline,
    _extendConversationOutline,
    _ensureConversationOutline,
    _newestFinalAnswerIdentity,
    _mintConversationTurnNode,
    _conversationOlderLane,
    _disposeConversationHistoryLanes,
    _conversationNewerLane,
    _loadConversationOlderPage,
    _loadConversationNewerPage,
    _ensureConversationChrome,
    _ensureConversationWindowStructure,
    _renderConversationHistoryEdge,
    _CONVERSATION_CATCHUP_DELAYS_MS,
    refreshStreamStatuses,
    _boundedStreamStatusResult,
    renderConversationEvent,
    populateConversationView,
    _populateConversationTurnsFromRecords,
    _conversationProjectionRecord,
    _rememberConversationImportState,
    _removeConversationState,
    _conversationViewLooksBlankForBeacon,
    _defaultTurnCtx,
    _appendReviewLiveEvent,
    _liveRowFromStreamEvent,
    _refreshLatestPromptTurnStatus,
    _conversationNodeFingerprint,
    _captureConversationScrollAnchor,
    _restoreConversationScrollAnchor,
    _reconcileConversationPageDom,
    _reconcileConversationPageDomLegacy,
    _streamState,
    getPreferredSessionView,
    setPreferredSessionView,
    getSessionNavigationView,
    setSessionNavigationView,
    applyPreferredSessionView,
    applySessionSurfacePreference,
    bindStreamTooltips,
    showStreamTooltip,
    hideStreamTooltip,
    _refreshVisibleStreamTooltip,
    _syncStreamTooltipStatus,
    _scheduleVisibleStreamTooltipRefresh,
    createConversationView,
    setConversationSurfaceVisible,
    _sessionSurfaceIds,
    setSessionView,
    onSessionSurfacePreference,
    _handleStreamTooltipMouseOver,
    _handleStreamTooltipMouseOut,
    _handleStreamTooltipDocumentPointerDown,
    _streamTooltipClosestSessionItem,
    _streamTooltipContains,
    _streamTooltipVisible,
    _tooltipProjectInfo,
    _tooltipShortPath,
    _createBoundedSeenSet,
    STREAM_SEEN_SET_LIMIT,
    _CONVERSATION_TRANSIENT_ESCALATION_MS,
    _conversationTransientRetryDelay,
    _nextConversationTransientRetryState,
    _resetConversationTransientRetry,
    _armConversationTransientRetry,
    _conversationPageNeedsRefresh,
  };
}

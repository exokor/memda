'use strict';

(function () {
  window.addEventListener('error', (event) => {
    window.ClientErrors.report(
      'global:error',
      event.error || new Error(event.message || 'window error'),
    );
  });
  window.addEventListener('unhandledrejection', (event) => {
    window.ClientErrors.report('global:unhandledrejection', event.reason);
  });

  const CHOICE_STILL_WAITING_MS = 5000;
  let mobileOwnerConnectPromise = null;
  let mobileOwnerConnectLease = null;
  let choiceStillWaitingTimer = null;
  let choiceStillWaitingSeq = 0;
  let detailWorkflowView = null;

  const phonePolicy = window.CTMMobilePrincipalUiPolicy; // The ONE phone scope predicate.

  const state = {
    auth: null,
    authActionReason: '',
    // Identity (promptKey, falling back to fingerprint) of a resume prompt a terminal
    // rejection has already proven dead — renderActiveResumePromptRow renders the escape
    // affordance instead of option buttons for this identity. Cleared implicitly whenever a
    // freshly rendered prompt carries a different identity.
    resumePromptRejectedIdentity: '',
    // Identity the user explicitly dismissed via "Show terminal". Suppresses the prompt row
    // entirely (no options, no affordance) until the identity changes — mirrors the desktop card
    // teardown. Sends nothing to the PTY; see handleResumePromptEscape.
    resumePromptEscapedIdentity: '',
    sessions: [],
    lanes: [],
    activeTab: 'status',
    // more.js's openMoreReviewBrowse sets this to 'review' while the Review browse
    // is the live More subview; the exported renderMore leaves #more-content alone
    // until Back (or re-entering the tab via setTab) clears it.
    moreSubview: '',
    activeSession: null,
    ws: null, wsReady: false, wsReconnectTimer: null, wsReconnectAttempt: 0, wsReconnectLog: [],
    wsOpenResetTimer: null,
    wsOpenedAt: 0, wsDownSince: 0,
    edgeBlockedUntil: 0,
    edgeBlockTimer: null,
    edgeBlockKind: '',
    wsHeartbeatTimer: null,
    wsPongTimer: null, wsPendingPingNonce: '', wsLastPongAt: 0, wsPingSentAt: 0,
    foregroundRecoveryTimer: null,
    foregroundRecoveryResolve: null, returnRetryTimer: null, returnRetryAttempt: 0, prepareRetryAttempt: 0, hiddenSince: 0, // The ONE return-retry timer + its attempt counter, the private-preparation ladder's own counter (a failed preparation must leave the next attempt armed — app.js:559 scheduleNextPreparationRetry), and the hidden-since stamp the return receipt's `hiddenMs` reads.
    refreshInFlight: null,
    refreshQueued: false,
    refreshTimer: null,
    fallbackRefreshTimer: null,
    activeStreamSessionId: null,
    activeStreamSubscribeRetryTimer: null,
    activeStreamSubscribeRetryAttempt: 0,
    activeStreamSubscribeRetrySessionId: null,
    streamSeqBySession: new Map(),
    connection: navigator.onLine ? 'stale' : 'offline',
    remote: null,
    composerSending: false,
    composerAttachments: [],
    attachmentSeq: 0,
    remoteOutbox: [],
    remoteOutboxTimer: null,
    remoteOutboxDraining: false,
    remoteOutboxStorage: {
      indexedDbLoaded: false,
      indexedDbAvailable: null,
      lastPersistError: '',
      persistTimer: null,
      persistInFlight: null,
      lastSyncAt: 0,
    },
    remoteSubmissions: new Map(),
    expandedTimelineTurnsBySession: new Map(),
    autoExpandedFinalSummaryTurnsBySession: new Map(),
    detail: {
      sessionId: null,
      messages: [],
      messageIndexByKey: new Map(),
      messageIndexBySemanticKey: new Map(),
      liveTail: null,
      choiceAction: emptyChoiceAction(),
      freeTextAnswer: null,
      submitInputAction: {
        inFlightKey: '',
        completedKey: '',
        completedAt: 0,
      },
      memdaActivity: null,
      memdaActivityLog: [],
      viewMode: 'conversation',
      refreshTimer: null,
      refreshInFlight: null,
      refreshPending: false,
      requestController: null,
      history: { hasMore: false, nextOffset: 0, loadingOlder: false, error: '', budget: null },
      etag: null, windowSig: '', verified: false, // The in-memory validator + verification state of the rows above — set by a validated 200 or a 304, cleared with the session
    },
    docViewer: {
      open: false,
      loading: false,
      error: '',
      path: '',
      line: 1,
      cwd: '',
      sessionId: '', machine: '',
      requestSeq: 0,
      document: null,
      review: null,
    },
    review: {
      open: false, loading: false, error: '',
      type: 'code',            // 'code' | 'doc'
      project: '', sessionId: '', sessionCwd: '', base: '', reviewId: null, machine: '',
      files: [], activeFile: '', comments: [],
      document: null,          // doc mode
      verdict: '', overall: '',
      requestSeq: 0,
    },
    reviewSheet: { open: false, kind: '' }, // kind: 'files' | 'base' | 'comment'
    approvalSheet: null, // { sessionId } while the exact-request approval sheet is open
    approvalExpiryTimer: 0, // the 60s banner-countdown tick (the phone app's only interval)
    memda: {
      sessionId: null,
      draft: '',
      alerts: [],
      health: null,
      healthTest: null,
      // The health banner's open-state signature (`CTMMemdaHealth.signature`) while open, or
      // null while closed. A new alert set yields a new signature, so the banner starts closed.
      healthBannerOpenSig: null,
    },
    // The last `host-dead` frame, or null.
    // Mirrors the desktop banner's fact shape so both surfaces
    // render the same policy text/actions.
    hostDead: null,
    detailScrollLock: {
      locked: false,
      scrollY: 0,
    },
    skillPicker: {
      visible: false,
      items: [],
      index: 0,
      triggerInfo: null,
      requestSeq: 0,
      inputId: '',
      input: null,
      lease: null,
      sessionId: '',
      agent: '',
      cwd: '',
      text: '',
      selectionStart: 0,
      selectionEnd: 0,
      context: null,
      itemsContext: null,
      itemElements: [],
    },
    projects: [], projectsError: false, // projectsError: this device's /api/projects read FAILED — never "no projects"
    // The machine registry, mirrored field for field from the desktop client —
    // same GET /api/machines rows, same reachable/unknown/unhealthy card states, same chip facts.
    // Empty until the hub answers; with zero machines nothing machine-shaped renders at all.
    machines: [],
    standupMachines: [], standupSelf: null, // Every enabled box off each standup snapshot (machines: [{instanceId, displayName, health}]); the home chips + coverage note read it, so an unreachable box is named without the new-session sheet. standupSelf is the serving machine's OWN identity off the same snapshot (self: {instanceId, displayName, os}) — the self chip, the new-session picker and the More copy name THIS machine from it, never from a literal
    // The project picked on this Mac before a box was chosen in the new-session sheet: the key the
    // same-repo prefill matches, and what "This Mac" restores.
    newSessionLocalCwd: '',
    workflowRoute: { pending: null },
    homeSearchQuery: '',
    // The tapped count button's bucket, '' = no
    // filter. In memory only (like homeSearchQuery), so a reload shows the full list.
    homeCountFilter: '',
    searchTimer: null,
    search: {
      query: '',
      loading: false,
      hasSearched: false,
      lastQuery: '',
      results: [],
      total: 0,
      sources: null,
      semantic: null,
      error: '',
      requestSeq: 0,
    },
    controlSending: false,
    wake: null, // The wake the phone is watching ({sessionId, epoch, startedAt, refreshRequested, timer}) — null when none
    controlStatus: {
      sessionId: '',
      text: '',
      kind: '',
    },
    promptHistory: {
      sessionId: null,
      lease: null,
      prompts: [],
      index: -1,
      draft: '',
      loading: false,
      loaded: false,
      requestSeq: 0,
      applying: false,
      loadPromise: null,
      loadLease: null,
      loadSessionId: null,
      loadRequestSeq: null,
    },
    sendMenu: {
      holdTimer: null,
      suppressNextClick: false,
      touchStartX: null,
      touchStartY: null,
    },
    queueBuilder: {
      open: false,
      sessionId: '',
      loading: false,
      saving: false,
      sending: false,
      error: '',
      status: '',
      statusKind: '',
      mode: 'manual',
      items: [],
      editingIndex: -1,
      editDraft: '',
      saveOperationToken: null,
      saveBusyToken: null,
      sendOperationToken: null,
      requestSeq: 0,
    },
    modelPicker: {
      open: false,
      mode: 'memda', // 'memda' = the Memda coding picker; 'session' = Lead / Delegate for a Claude or Codex session
      sessionId: '',
      inputId: '',
      loading: false,
      error: '',
      models: [],
      counts: null,
      catalogLease: null,
      view: null,
      action: null,
      controller: null,
      query: '',
      loaded: false,
      requestSeq: 0,
    },
    worktreeFinish: {
      open: false,
      busy: false,
      error: '',
      target: null,
      candidates: [],
      action: 'finish',
      skill: null,
      skillLoading: false,
      skillResolved: false,
      requestSeq: 0,
    },
    push: {
      loaded: false,
      supported: false,
      settings: null,
      subscriptions: [],
      publicKey: '',
      error: '',
    },
    phoneHealth: {
      loaded: false,
      data: null,
      error: '', fetchedAt: 0,
    },
    originMigration: null,
    restart: {
      status: 'idle',
      activeSessions: 0,
      message: '',
    },
    statusDefaultDetail: {
      suppressedSessionId: '',
      pendingSessionId: '',
    },
    dismissedStatusCards: new Map(),
    sessionsLoaded: false,
    sessionsFromCache: false,
    cacheBlockedByAuth: false,
    transientAuth: null, reachCheckAt: null, reachChecking: false, edgeCheck: null, // The unreachable notice's own state — the last explicit re-check stamped, and whether one is running; the relay-apex probe's verdict ('pending'|'skipped'|'edge_answers'|'edge_silent')
    remoteStatusLoading: false,
    remoteStatusPromise: null,
    standupRevision: '',
    standupGeneratedAt: '',
    titleEdit: {
      sessionId: null,
      editor: null,
      lastTapAt: 0,
      lastTapX: 0,
      lastTapY: 0,
    },
    appRuntime: {
      loaded: null,
      latest: null,
      reloadRequired: false,
      reloadReason: '',
    },
  };

  const $ = (id) => document.getElementById(id);
  const MOBILE_ASSET_VERSION = String(
    document.querySelector('meta[name="ctm-mobile-asset-version"]')?.getAttribute('content')
    || window.CTM_MOBILE_ASSET_VERSION
    || 'dev',
  );
  // The bounded recovery trace. Its instance label comes ONLY from the verified WS hello
  // (noteAuthenticatedInstance); reachability/health is never treated as identity.
  const mobileRecoveryTrace = window.CTMMobilePrincipalAccess.createMobileRecoveryTrace({ window, assetVersion: MOBILE_ASSET_VERSION });
  function recordAuthRecovery(event, fields = {}) { return mobileRecoveryTrace.record(event, fields); }
  const TERMINAL_PROTOCOL_EPOCH = 2;
  const MOBILE_TRANSIENT_AUTH_MESSAGE = 'CTM is reconnecting this phone. Keeping you signed in.';
  const PUSH_HOME_SCREEN_HELP = 'Open CTM from the installed Home Screen app to enable iPhone Web Push.';
  const PUSH_UNSUPPORTED_HELP = `${PUSH_HOME_SCREEN_HELP} Safari browser tabs cannot receive CTM push alerts.`;
  const MOBILE_TRANSIENT_AUTH_EMPTY_MESSAGE = globalThis.CTMPhoneBlockedState.RECONNECTING_COPY; // One literal, owned by public/m/phone-blocked-state.js, so the blocked card and these two inline renders cannot drift
  const MOBILE_TRANSIENT_AUTH_ACTION_MESSAGE = 'CTM is reconnecting this phone. Keep this page open, then try again after it shows Live.';
  const COMPOSER_ATTACHMENT_STATUS_SOURCE = 'attachment';
  const MEMDA_ACTIVITY_LOG_LIMIT = 8;
  const APP_RELOAD_CHANNEL_NAME = 'ctm-app-update';
  const THEME_STORAGE_KEY = 'ctm.theme.mode';
  const MOBILE_ATTACHMENT_MAX_BYTES = 10 * 1024 * 1024;
  // Freshness cluster lives in public/m/transcript-freshness.js — this is the whole wiring (the phone-presence.js pattern: app.js injects the app-level operations, the module owns no app state).
  const transcriptFreshness = window.CTMMobileTranscriptFreshness.createTranscriptFreshness({
    getState: () => state, isDetailOpen: () => isDetailOpen(), getDocument: () => document, loadMessages: (...a) => loadMessages(...a), api: (...a) => api(...a), getLease: () => mobilePrivateLease, isPrivateReady: () => mobilePrivateReady, isLeaseCurrent: (...a) => privateLeaseCurrent(...a), leaseChangedError: () => privateScopeChangedError(), normalizePayload: (page) => window.CTMMobilePrivateApi.normalizeSessionMessagesPayload(page), pageNeedsTurnAnchor: (...a) => pageNeedsTurnAnchor(...a), lastPromptBoundaryIndex: (...a) => lastPromptBoundaryIndex(...a),
  });
  const { detailMessageWindowParams, detailMessageWindowSignature, fetchSessionMessagesPage, loadSessionMessagesWindow, setTranscriptFreshness, revalidateActiveTranscript } = transcriptFreshness; // The module behind the next line lives in public/m/transcript-retry.js, so app.js (line-frozen) keeps call sites only.
  const detailTranscriptRetry = window.CTMMobileTranscriptRetry.createDetailRetry({ run: ({ sessionId }) => { if (isDetailOpen() && state.activeSession?.id === sessionId) revalidateActiveTranscript('retry'); }, isSessionOpen: (sessionId) => isDetailOpen() && state.activeSession?.id === sessionId, isTransient: (err) => isTransientMobileAuthError(err) });
  const detailPauseNotice = window.CTMMobileTranscriptRetry.createDetailPauseSync({ getBox: () => $('detail-messages'), esc, isDetailOpen: () => isDetailOpen(), getVerdict: () => (mobilePrivateReady ? null : phoneBlockedVerdict()), rerun: () => revalidateActiveTranscript('retry') }); // A GENUINE pause tears the private surfaces down, so the open detail view must say so itself — driven from renderStatus (one call site), never a second renderer
  const MOBILE_DETAIL_RENDER_MAX_MESSAGES = 480;
  const SEND_LONG_PRESS_MS = 520;
  const DETAIL_SPLIT_QUERY = '(min-width: 900px) and (min-height: 650px)';
  const MOBILE_SESSION_CACHE_KEY = 'sessionSnapshot.v1';
  const MOBILE_FORCE_FULL_REFRESH_KEY = 'ctm.mobile.forceFullRefresh.v1';
  const MOBILE_DISMISSED_STATUS_CARDS_KEY = 'dismissedStatusCards.v1';
  const MOBILE_DISMISSED_STATUS_CARDS_MAX = 200;
  const MOBILE_SESSION_CACHE_FRESH_AGE_MS = 12 * 60 * 60 * 1000, MOBILE_SESSION_CACHE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000, MOBILE_SESSION_CACHE_MAX_SESSIONS = 500;
  const MOBILE_DETAIL_CACHE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000, MOBILE_DETAIL_CACHE_MAX_SESSIONS = 40, MOBILE_DETAIL_CACHE_MAX_MESSAGES = 80, MOBILE_DETAIL_CACHE_MAX_TEXT_CHARS = 12000;
  const REMOTE_OUTBOX_STORAGE_KEY = 'remoteOutbox.v1';
  const REMOTE_OUTBOX_DB_NAME = 'ctm-mobile-outbox';
  const REMOTE_OUTBOX_DB_VERSION = 1;
  const REMOTE_OUTBOX_DB_STORE = 'remoteOutbox';
  const REMOTE_OUTBOX_MAX_ITEMS = 50;
  const REMOTE_OUTBOX_RETRY_DELAYS_MS = [1200, 3000, 7000, 15000, 30000, 60000, 120000];
  const pendingManualOutboxChecks = new Map();
  const pendingDurableOutboxWrites = new Map();
  const privateRequestControllers = new Set();
  const phoneModelRequestControllers = new Set();
  let enqueueRemoteOutboxChain = Promise.resolve(), remoteOutboxMirrorDeferred = false;
  let remoteOutboxPersistence = null, mobilePrivateStateRuntime = null, mobilePrivateLease = null, mobilePrivateCache = null, mobilePrivateApi = null, mobilePrivateScope = null;
  let mobilePrivatePreparationOperation = null, mobilePrivatePreparationInFlight = false, unleasedIdentityReadDepth = 0; // mobilePrivatePreparationInFlight: true from the moment init()/retryPrivateStatePreparation() starts a preparation until THAT operation settles — a return gate must not arm a second 0 ms retry over one already running (a boot-pageshow regression). unleasedIdentityReadDepth is non-zero only for the synchronous prologue of a declared unleased identity probe (see api()); the transport captures the lease before its first await, so no concurrent read can observe it.
  let mobileStartupPushContinuations = 0;
  let remoteStatusLease = null, refreshInFlightLease = null, detailRefreshLease = null, detailRefreshOperation = null, detailOpenedOnce = false, refreshInFlightMeta = null; // False until the first detail open since this page load, so that open is classified as 'load' — a reload after an iOS discard is exactly such a load (document.wasDiscarded fires no second classification)
  let mobilePrivateReady = false;
  const preparationRetry = window.CTMMobilePrincipalAccess.createPreparationRetry({
    getOperation: () => mobilePrivatePreparationOperation, isReady: () => mobilePrivateReady,
    canRun: () => navigator.onLine && isForeground() && !mobileAuthRecoveryStarted,
    retry: retryPrivateStatePreparation, setTimeout, clearTimeout, now: () => Date.now(),
  });
  function privateLeaseCurrent(lease = mobilePrivateLease) { return Boolean(lease && lease === mobilePrivateLease && mobilePrivateStateRuntime?.isCurrent(lease)); }
  function capturedPrivateStorage(lease = mobilePrivateLease) {
    return privateLeaseCurrent(lease) ? { lease, storage: mobilePrivateStateRuntime.storageFor(lease) } : null;
  }
  function createMobilePrivateCacheForLease(lease) {
    return window.CTMMobilePrivateCache.createMobilePrivateCache({ state, getCapturedStorage: () => capturedPrivateStorage(lease), isCurrent: privateLeaseCurrent,
      limits: { dismissedStatusCardsMax: MOBILE_DISMISSED_STATUS_CARDS_MAX, sessionCacheFreshAgeMs: MOBILE_SESSION_CACHE_FRESH_AGE_MS, sessionCacheMaxAgeMs: MOBILE_SESSION_CACHE_MAX_AGE_MS, sessionCacheMaxSessions: MOBILE_SESSION_CACHE_MAX_SESSIONS,
        detailCacheMaxAgeMs: MOBILE_DETAIL_CACHE_MAX_AGE_MS, detailCacheMaxSessions: MOBILE_DETAIL_CACHE_MAX_SESSIONS, detailCacheMaxMessages: MOBILE_DETAIL_CACHE_MAX_MESSAGES, detailCacheMaxTextChars: MOBILE_DETAIL_CACHE_MAX_TEXT_CHARS },
      dependencies: { isOptimisticPhoneTimelineMessage, messageText, shouldSuppressTimelineMessage, mobileReviewRole, timelineTimestampRaw, durableTranscriptMessages, observedTimeMs, renderMessages, setConnection, render } });
  }
  function createTimelineThumbnailCacheForLease(lease) {
    return window.CTMMobilePrivateCache.createTimelineThumbnailCache({ getLease: () => lease, isCurrent: privateLeaseCurrent,
      verifyCurrent: (captured) => mobilePrivateStateRuntime.verifyCurrent(captured), fetch: window.fetch.bind(window), URL, document,
      maxEntries: TIMELINE_THUMBNAIL_CACHE_MAX_ENTRIES, maxBytes: TIMELINE_THUMBNAIL_CACHE_MAX_BYTES, maxItemBytes: TIMELINE_THUMBNAIL_CACHE_MAX_ITEM_BYTES,
      cacheable: cacheableTimelineImageSrc, canonicalize: canonicalTimelineImageSrc });
  }
  function bindRemoteOutboxPersistence(lease) {
    remoteOutboxPersistence?.dispose?.();
    remoteOutboxPersistence = window.CTMMobileOutboxPersistence.createOutboxPersistence({
      getIndexedDB: () => privateLeaseCurrent(lease) && typeof indexedDB !== 'undefined' ? indexedDB : null,
      dbName: mobilePrivateStateRuntime.databaseName(REMOTE_OUTBOX_DB_NAME, lease), version: REMOTE_OUTBOX_DB_VERSION,
      storeName: REMOTE_OUTBOX_DB_STORE, normalizeEntry: normalizeRemoteOutboxEntry, isCurrent: () => privateLeaseCurrent(lease),
    });
  }
  async function prepareMobilePrivateState(operation) {
    if (!mobilePrivateStateRuntime) mobilePrivateStateRuntime = window.CTMMobilePrivateStateRuntime.createMobilePrivateStateRuntime({ window, principalAccess: window.CTMMobilePrincipalAccess, getIdentityCache: () => identityCache, scopeFactory: (options) => (mobilePrivateScope = window.CTMPrivateStateScope.createPrivateStateScope({ ...options, verifyReuseWindow: true, verificationReadTimeoutMs: returnVerifyDeadlineMs, transientVerifyKeepsReady: true })), // `verificationReadTimeoutMs` sizes the scope's identity VERIFICATION read to the return deadline while a return epoch is unresolved (nothing else changes — the scope's default stays 10000 ms): the phone page opts into the settled-ok verify reuse window and keeps the raw scope so api() can clear it on a 401/403/mismatch
      onBlocked: (snapshot) => { if (snapshot?.code) state.privateScopeError = String(snapshot.code); if (mobilePrivateLease) retireMobilePrivateLease(mobilePrivateLease); else mobilePrivateReady = false; } });
    const lease = await mobilePrivateStateRuntime.prepare();
    if (!operation || mobilePrivatePreparationOperation !== operation) return null;
    if (!lease || !mobilePrivateStateRuntime.isCurrent(lease)
      || !mobilePrivateStateRuntime.matchesAuth(operation.principalAuth, lease)) {
      if (mobilePrivatePreparationOperation !== operation) return null;
      identityCache.clear(); mobilePrivateLease = null; mobilePrivateReady = false; mobilePrivateCache = null; // An unattached lease keeps no identity bytes
      state.sessions = []; state.sessionsLoaded = true; state.remoteOutbox = []; syncPoolOutboxPendingMarker(); state.composerClaim = { sessionId: '', entryId: '' }; // An unattached lease keeps no claim on a send that no longer exists
      state.privateScopeError = mobilePrivateStateRuntime.snapshot()?.code || 'private_scope_unavailable';
      setConnection('offline', phoneBlockedVerdict().chip); // The chip is the classifier's verdict, never a fixed "paused"
      render();
      // The boot API call did not reach this origin. This is the seam that always runs —
      // a return-triggered preparation retry (recoverMobileConnection → armPrivatePreparationRetry) supersedes
      // init() and skips its own boot seam — and attemptPhonePoolFailover() probes the pool at most once per
      // page, only for an unreachable origin and only before any lease attached, so the ladder cannot re-probe.
      attemptPhonePoolFailover();
      return null;
    }
    if (mobilePrivatePreparationOperation !== operation || !mobilePrivateStateRuntime.isCurrent(lease)) return null;
    identityCache.clear(); mobilePrivateLease = lease; mobilePrivateCache = createMobilePrivateCacheForLease(lease); mobileTimelineThumbnailCache = createTimelineThumbnailCacheForLease(lease); bindRemoteOutboxPersistence(lease);
    mobilePrivateReady = true; state.privateScopeError = ''; state.reachAutoRetryFor = ''; state.poolFailoverAttempted = true; // A lease attached, so the boot window is closed (no failover mid-session); any path that ends the pause (the tap included) re-arms the one automatic retry
    return lease;
  }
  function retireMobilePrivateLease(lease = mobilePrivateLease) {
    if (!lease || lease !== mobilePrivateLease || !mobilePrivateStateRuntime) return false;
    identityCache.clear(); window.CTMNativeSubagentReview?.close(); // The retired lease's identity bytes are dropped
    retireDetailWorkflowView();
    const persistence = remoteOutboxPersistence, thumbnailCache = mobileTimelineThumbnailCache;
    mobilePrivateReady = false; mobilePrivateLease = null; mobilePrivateCache = null; mobileTimelineThumbnailCache = null; remoteOutboxPersistence = null;
    if (mobileOwnerConnectLease === lease) { mobileOwnerConnectPromise = null; mobileOwnerConnectLease = null; }
    thumbnailCache?.dispose();
    persistence?.dispose?.();
    const staleSocket = state.ws; state.ws = null; state.wsReady = false; clearWsReconnectTimer(); clearWsLivenessTimers(); if (staleSocket && isWsOpen(staleSocket)) recordSocketEnd('lease', null); try { staleSocket?.close(); } catch { /* expected: invalidation can race socket close */ }
    clearTimeout(state.remoteOutboxTimer); state.remoteOutboxTimer = null;
    clearTimeout(state.remoteOutboxStorage.persistTimer); state.remoteOutboxStorage.persistTimer = null;
    state.remoteOutbox = []; syncPoolOutboxPendingMarker(); state.remoteOutboxDraining = false; state.composerClaim = { sessionId: '', entryId: '' }; state.sessions = []; state.sessionsLoaded = true; state.sessionsFromCache = false; // Retiring the lease drops the claim with the outbox it named
    state.activeSession = null; state.detail.sessionId = null; state.detail.messages = []; state.remoteSubmissions.clear();
    state.remote = null; state.remoteStatusPromise = null; state.remoteStatusLoading = false; remoteStatusLease = null;
    state.remoteOutboxStorage.persistInFlight = null; remoteOutboxMirrorDeferred = false;
    pendingManualOutboxChecks.clear(); pendingDurableOutboxWrites.clear(); state.dismissedStatusCards.clear(); closeDetailShell();
    // The retire CLOSED the owner's detail view, so the hash must stop naming the session — the
    // rule closeDetail() already applies on the owner's way back to the list. Left naming it, the hash is
    // a live directive: initializePrivateConsumers() (which every lease — boot and re-prepare — runs)
    // calls handleDeepLink() in the same tick, re-opening the detail view of the very session whose lease
    // was just dropped, so the retired view comes back and the owner can no longer reach the row.
    if (/^#agent\//.test(location.hash || '')) replaceHash(`#${/^(status|agents|memda|search|more)$/.test(state.activeTab || '') ? state.activeTab : 'status'}`);
    clearTimeout(state.refreshTimer); state.refreshTimer = null; clearTimeout(state.fallbackRefreshTimer); state.fallbackRefreshTimer = null;
    clearTimeout(state.foregroundRecoveryTimer); state.foregroundRecoveryTimer = null; state.foregroundRecoveryResolve?.(false); state.foregroundRecoveryResolve = null;
    clearInterval(state.approvalExpiryTimer); state.approvalExpiryTimer = 0;
    privateRequestControllers.forEach((controller) => controller.abort()); privateRequestControllers.clear();
    clearTimeout(state.searchTimer); state.searchTimer = null; state.detail.requestController?.abort?.();
    state.detail.requestController = null; state.detail.refreshInFlight = null; detailRefreshLease = null; detailRefreshOperation = null;
    state.review.requestSeq += 1; state.review.open = false; state.review.files = []; state.review.comments = []; state.review.document = null; state.reviewSheet = { open: false, kind: '' };
    state.docViewer.requestSeq += 1; state.docViewer.open = false; state.docViewer.document = null; state.projects = [];
    state.homeSearchQuery = ''; state.search.requestSeq += 1; state.search.results = []; state.search.query = ''; state.search.lastQuery = '';
    state.promptHistory.requestSeq += 1; state.promptHistory.prompts = []; state.promptHistory.draft = ''; state.memda.sessionId = null; state.memda.draft = ''; state.memda.alerts = [];
    state.memda.health = null; state.memda.healthTest = null; state.memda.healthBannerOpenSig = null; state.push.loaded = false; state.push.settings = null; state.push.subscriptions = []; state.phoneHealth = { loaded: false, data: null, error: '', fetchedAt: 0 };
    state.skillPicker.requestSeq += 1; privateQueueActions.retire();
    state.modelPicker.requestSeq += 1;
    state.modelPicker.controller?.abort();
    phoneModelRequestControllers.forEach((controller) => controller.abort()); phoneModelRequestControllers.clear();
    state.modelPicker.controller = null; state.modelPicker.view = null; state.modelPicker.action = null;
    state.modelPicker.open = false; state.modelPicker.mode = 'memda'; state.modelPicker.sessionId = ''; state.modelPicker.inputId = '';
    state.modelPicker.models = []; state.modelPicker.counts = null; state.modelPicker.catalogLease = null;
    state.modelPicker.loading = false; state.modelPicker.loaded = false; state.modelPicker.error = ''; state.modelPicker.query = '';
    phoneModelSheet?.retire?.();
    state.worktreeFinish.requestSeq += 1; state.worktreeFinish.open = false; state.worktreeFinish.busy = false; state.worktreeFinish.target = null; state.worktreeFinish.candidates = []; state.worktreeFinish.skill = null;
    state.composerAttachments = [];
    state.titleEdit.editor = null; state.titleEdit.sessionId = null;
    const privateTitle = $('detail-title');
    if (privateTitle) { privateTitle.classList.remove('editing', 'saving'); privateTitle.textContent = ''; }
    const newSessionSheet = $('new-session-sheet');
    if (newSessionSheet) newSessionSheet.hidden = true;
    $('new-session-project')?.replaceChildren();
    const newSessionPrompt = $('new-session-prompt');
    if (newSessionPrompt) newSessionPrompt.value = '';
    const worktreeSheet = $('worktree-finish-sheet');
    if (worktreeSheet) worktreeSheet.hidden = true;
    for (const id of ['worktree-finish-title', 'worktree-finish-copy', 'worktree-finish-branch', 'worktree-finish-path',
      'worktree-finish-session', 'worktree-finish-counts', 'worktree-finish-skill', 'worktree-finish-error']) {
      const label = $(id);
      if (label) label.textContent = '';
    }
    const worktreePlan = $('worktree-finish-plan');
    if (worktreePlan) worktreePlan.replaceChildren();
    const worktreeSelect = $('worktree-finish-session-select');
    if (worktreeSelect) worktreeSelect.replaceChildren();
    closeReview(); render();
    return true;
  }
  function invalidateMobilePrivateState(lease = mobilePrivateLease) {
    if (lease && lease !== mobilePrivateLease) return false;
    if (!lease && mobilePrivateLease) return false;
    mobilePrivatePreparationOperation = null; mobilePrivatePreparationInFlight = false; // an invalidation ends any preparation this page was tracking (its supersede guard leaves the flag alone), so a later return may arm the ladder again
    // This is the phone's private-UI teardown (also reached from
    // beginMobileAuthRecovery / mobileOwnerAuthRequired). The Memda shell is
    // mounted over the lease, so it goes down with it — its next mount happens
    // on the next lease (see renderMemda).
    destroyMemdaShell();
    if (!mobilePrivateStateRuntime) return true;
    if (!lease) { mobilePrivateStateRuntime.invalidate(); return true; }
    if (!retireMobilePrivateLease(lease)) return false;
    mobilePrivateStateRuntime.invalidate();
    return true;
  }
  function initializePrivateConsumers(lease) {
    if (!privateLeaseCurrent(lease)) return false;
    preparationRetry.clear(); state.prepareRetryAttempt = 0; detailTranscriptRetry.wake(); // a ready lease ends the preparation ladder (and the next scope-ready notify runs the one pending detail re-run at once)
    loadDismissedStatusCards(); loadRemoteOutbox();
    const fullRefreshReason = consumeFullStandupRefreshRequest();
    if (fullRefreshReason) clearSessionSnapshotCache();
    else restoreSessionSnapshot();
    if (!privateLeaseCurrent(lease)) return false;
    handleDeepLink(); render(); hydrateRemoteOutboxFromIndexedDb().catch(() => {}); initAppReloadChannel();
    const firstRefresh = refresh({ forceFull: !!fullRefreshReason }).catch(() => {}); globalThis.CtmPhoneOwnerAsks?.refresh?.(); // The phone's owner-ask inbox reads the moment its REAL precondition — the authenticated private lease — is true. Its install-time read runs at app.js evaluation, long before this lease exists, so api() refuses it (`private_scope_changed`, public/m/private-api.js) and NO /api/owner-asks request is ever made: the inbox then waits on an unrelated `sessions-changed` push that may never come (cold loads can all miss it). Poked HERE, beside the app's own first private read — the one place every lease (boot and re-prepare) passes through. Appended to the existing line, net 0 (public/m/app.js is line-frozen); globalThis, not window — this function is sliced out and run in a bare realm by tests/phone-owner-asks.test.js
    loadProjects().catch(() => {});
    firstRefresh.then(() => {
      if (!privateLeaseCurrent(lease)) return false;
      mobileStartupPushContinuations += 1;
      return loadPushState();
    }).then(() => {
      if (privateLeaseCurrent(lease) && state.activeTab === 'more') renderMore();
    }).catch(() => {});
    scheduleRemoteOutboxDrain(0); startFallbackRefreshLoop(); startApprovalExpiryTicker();
    return true;
  }
  async function retryPrivateStatePreparation() {
    const operation = {};
    mobilePrivatePreparationOperation = operation; mobilePrivatePreparationInFlight = true;
    try {
      const principalAccess = window.CTMMobilePrincipalAccess; // The identity read comes FIRST — the live lease and the last list stay on screen while it is unresolved, so a dead transport can never unmount the Status list before a verdict exists (the teardown below runs ONLY once a fresh identity is in hand)
      await principalAccess?.prepare?.();
      if (mobilePrivatePreparationOperation !== operation) return false;
      const identity = await api('/api/auth/me', { unleasedIdentityRead: true, timeoutMs: window.CTMStatusFreshness.returnReadTimeoutMs(linkRtoMs()) }); // A hung preparation costs ≤ 4-10 s before the ladder's next attempt, never the 30-60 s default read deadline (a first attempt can abort and leave nothing armed). The probe is UNLEASED — it asks who this phone is NOW while the lease it is about to replace stays attached, so it must not be scoped to, or validated against, that lease: private-api.js's /api/auth/me identity-mismatch guard is for a steady-state read, and with the stale lease attached it turned every identity change into `private_scope_changed`, so this function always returned false
      if (mobilePrivatePreparationOperation !== operation) return false;
      const auth = identity?.auth;
      if (!auth || auth.authenticated !== true) {
        if (mobilePrivatePreparationOperation !== operation) return false;
        state.auth = null;
        setConnection('offline', 'Sign in');
        render();
        return false;
      }
      const observed = await principalAccess.observeIdentity?.(auth);
      if (mobilePrivatePreparationOperation !== operation) return false;
      if (!observed || observed.auth !== auth) return false;
      operation.principalAuth = auth;
      state.auth = auth;
      recordAuthRecovery('identity', { status: 200, authenticated: true, source: auth.source || '' });
      if (mobilePrivateLease && mobilePrivateStateRuntime) { const attachedLease = mobilePrivateLease; if (!retireMobilePrivateLease(attachedLease)) return false; mobilePrivateStateRuntime.invalidate(); } // The previous lease AND its in-flight verification are retired HERE — after the new identity is in hand, never before it, so a transport miss cannot reach the teardown at all
      const lease = await prepareMobilePrivateState(operation);
      if (mobilePrivatePreparationOperation !== operation || !lease || !privateLeaseCurrent(lease)) return false;
      initializePrivateConsumers(lease);
      return true;
    } catch { return false; } finally { if (mobilePrivatePreparationOperation === operation) mobilePrivatePreparationInFlight = false; if (!mobilePrivateReady) scheduleNextPreparationRetry(); } // EVERY unsuccessful attempt (a throw, a rejected identity, or a scope that prepared nothing) leaves the NEXT one armed — the gate could arm ONE attempt and a hung read left the page dead for the rest of the window. A superseded operation (a newer review owns the pointer) leaves the flag to that newer one, so the return gate stays suppressed while that one is still running
  }
  function armPrivatePreparationRetry(delayMs) { if (preparationRetry.isPending()) { const woke = preparationRetry.wake(); return woke; } if (mobilePrivateLease) { return false; } if (!mobilePrivatePreparationOperation) mobilePrivatePreparationOperation = {}; const armed = preparationRetry.schedule(delayMs); return armed; } function scheduleNextPreparationRetry() { if (mobilePrivateReady || !isForeground() || isEdgeBlockedNow()) { return false; } state.prepareRetryAttempt = (Number(state.prepareRetryAttempt) || 0) + 1; const armed = preparationRetry.schedule(window.CTMStatusFreshness.returnRetryDelayMs(state.prepareRetryAttempt)); return armed; } function recoverAbandonedOutboxDelivery() { armPrivatePreparationRetry(2200); } // an abandoned delivery leaves the row 'sending' with no retry armed, and invalidation nulled the operation preparationRetry keys on, so an abandoned delivery re-arms it with a fresh pending operation; preparationRetry's own canRun (online, foreground, no owner-login recovery) and wake() decide when retryPrivateStatePreparation runs, so this acts only when nothing else owns recovery
  const ACTIVE_STREAM_SUBSCRIBE_RETRY_DELAYS_MS = [250, 750, 1500];
  const WS_HEARTBEAT_MS = 25 * 1000;
  const WS_FOREGROUND_PONG_TIMEOUT_MS = 2500;
  // A socket that stayed open at least this long is a healthy connection, so the
  // next failure starts the backoff ladder from the bottom instead of climbing forever.
  const WS_OPEN_RESET_THRESHOLD_MS = 10_000;
  const MAX_SET_TIMEOUT_MS = 2 ** 31 - 1; // setTimeout clamps at 2^31-1 ms; a blocked_until further out still needs a timer.
  const PHONE_HEALTH_TTL_MS = 60_000, identityCache = window.CTMMobilePrivateApi.createIdentityCache(); // Phone health (~10 KB) is re-read at most once a minute (an explicit user re-check or a lease change jumps the TTL); identityCache is the phone's ONE identity memory (ETag + body per identity path) shared by the transport, principal-access and the private-state scope — created first so the runtime and the lazily-created private api share one map.
  const wsLiveness = window.CtmReconnectPolicy.createWsLiveness({ heartbeatMs: WS_HEARTBEAT_MS, minDeadlineMs: WS_FOREGROUND_PONG_TIMEOUT_MS }), socketLedger = window.CtmReconnectPolicy.createSocketLedger(); // The estimator + socket ledger live in reconnect-policy.js; this is the whole wiring.
  const recordSocketEnd = (trigger, event, sock = state.ws) => { state.wsDownSince = state.wsDownSince || Date.now(); return socketLedger.record(trigger, { code: event?.code, reason: event?.reason, now: Date.now(), openedAt: state.wsOpenedAt, liveness: wsLiveness.snapshot(), socket: sock }); }; // `sock` is the identity key — the ledger keeps ONE entry per socket (first cause wins), so a phone-initiated close is not counted again when its own `close`/`error` event reaches the listener. The FIRST socket end after an open stamps state.wsDownSince, so the next `hello` can tell a blip from a long disconnect.
  // The presence freshness wiring lives in public/m/phone-presence.js — this file gets call sites only (it sits at its file-size freeze); the freshness model, its return receipt and the ONE shared row-age ticker live in the two new modules.
  const freshness = window.CTMStatusFreshness.createStatusFreshness(), ageTicker = window.CTMRowAgeTicker.createRowAgeTicker({ root: $('status-body') || document, format: (ms) => relativeAgeText(ms) }), returnReceipt = window.CTMStatusFreshness.createReturnReceipt({ post: (payload) => api('/api/phone/return-receipt', { method: 'POST', body: payload, timeoutMs: 8000 }).catch(/* expected: the return receipt is best-effort telemetry — a refused or offline post must never disturb the phone's return */ () => null) });
  const phonePresence = window.CTMMobilePhonePresence.createPhonePresence({
    isForeground, unsubscribeActiveStream, sendActiveStreamSubscription, scheduleActiveStreamSubscriptionRetry, scheduleRefresh, scheduleRemoteOutboxDrain, recoverMobileConnection, clearWsReconnectTimer, recordSocketEnd, getActiveStreamSessionId: () => state.activeStreamSessionId,
    getWs: () => state.ws, setWsReady: (ready) => { state.wsReady = ready; }, clearFallbackRefreshTimer: () => { clearTimeout(state.fallbackRefreshTimer); state.fallbackRefreshTimer = null; }, getDocument: () => document, getDetailView: () => $('detail-view'), getDetailMessages: () => $('detail-messages'), revalidateActiveTranscript, stopRowAges: () => ageTicker.stop(), startRowAges: () => ageTicker.start(), cancelReturnRetry, // The presence module's one return hook — a visible transition re-checks the open transcript at once, on both of its paths; hiding stops the age chain and the return ladder, showing ticks the ages at once
  });
  function freshnessVerdict() { return freshness.verdict({ wsReady: state.wsReady, online: navigator.onLine }); }
  function renderStatusFreshness() { const v = freshnessVerdict(); $('status-body')?.classList.toggle('is-stale', v.kind !== 'live'); const chip = $('connection-chip'); if (chip && v.kind !== 'live' && (state.connection === 'live' || state.connection === 'secure')) chip.textContent = v.kind === 'offline' ? 'Offline' : v.kind === 'updating' ? 'Updating…' : 'Stale'; const line = freshness.staleLine(v); const head = $('status-head'); if (!head) return; let el = $('status-stale-line'); if (!line) { el?.remove(); return; } if (!el) { el = document.createElement('div'); el.id = 'status-stale-line'; el.className = 'status-stale-line'; head.appendChild(el); } if (el.textContent !== line) el.textContent = line; } // The ONE verdict the pill and the stale line read, and its render (one line under the counts + `is-stale` on the list). On a return the pill must read "Updating…" BEFORE any response, so this also rewrites a chip that still says Live/Verified — text only, `state.connection` and the relay state are left to setConnection, which is the pill's only other writer. The line is an EXTRA CHILD of #status-head, re-added after a render, so writeHtmlIfChanged's stored markup for that element is never disturbed.
  function cancelReturnRetry() { if (state.returnRetryTimer) clearTimeout(state.returnRetryTimer); state.returnRetryTimer = null; state.returnRetryAttempt = 0; } // ONE timer, cancelled on hidden / on a newer epoch / on success, refired on the bounded ladder (never > 15 s).
  function scheduleReturnRetry(returnEpoch) { if (state.returnRetryTimer) clearTimeout(state.returnRetryTimer); state.returnRetryTimer = null; if (!isForeground() || isEdgeBlockedNow() || freshnessVerdict().kind === 'live') return; const attempt = state.returnRetryAttempt; state.returnRetryAttempt = attempt + 1; const timer = setTimeout(() => { /* deadline-exempt: bounded retry ladder — one timer, already capped at 15 s by returnRetryDelayMs */ if (state.returnRetryTimer !== timer) return; state.returnRetryTimer = null; if (!isForeground() || freshness.epoch !== returnEpoch || isEdgeBlockedNow() || freshnessVerdict().kind === 'live') return; Promise.resolve(refresh({ returnEpoch })).catch(/* expected: the ladder's own failure is already recorded by refresh()'s noteFailed; this observation only keeps the rejection from being unhandled */ () => {}); }, window.CTMStatusFreshness.returnRetryDelayMs(attempt)); state.returnRetryTimer = timer; }
  function linkRtoMs() { const liveness = wsLiveness.snapshot(); return liveness.srttMs > 0 ? liveness.srttMs + Math.max(100, 4 * liveness.rttvarMs) : null; } function returnVerifyDeadlineMs() { return freshness.epoch > 0 && freshnessVerdict().kind !== 'live' ? window.CTMStatusFreshness.returnReadTimeoutMs(linkRtoMs()) : undefined; } // The link RTO the return deadline is scaled from (the same estimator private-api.js reads); `returnVerifyDeadlineMs` is the deadline the private-state scope gives its IDENTITY VERIFICATION read — the return deadline while a return epoch is unresolved (a dead socket then costs ≤ 2 × the deadline instead of the fixed 2 × 10 s that stalled the page for ~20 s), and `undefined` — i.e. the scope's own 10000 ms default — for every other page state.
  window.CTMPromptCard?.configure?.({ deps: { sendWs, enqueue: (type, body, opts) => enqueueRemoteAction(type, body, opts), getSessionTitle: (id) => findSession(id)?.title || '', getMachine: () => state.remote?.instance?.name || '', onStatus: (text, kind) => setComposerStatus(text, kind), repaint: () => renderUnifiedTimeline(), onCardHide: (sessionId) => { const hideId = String(sessionId || ''); if (!hideId) return; if (String(state.activeStreamSessionId || '') === hideId) subscribeActiveStream(hideId).catch((error) => { window.ClientErrors.report('mobile-stream-resubscribe', error, { sessionId: hideId }); }); else unsubscribeActiveStream(hideId); } } }); window.CTMPromptCardTriggers?.configure?.({ deps: { openCard: (id, opts) => window.CTMPromptCard?.open?.(id, opts), isCardOpen: (id) => window.CTMPromptCard?.wantsScreen?.(id) === true, getActiveDetailSessionId: () => state.activeSession?.id || '', resubscribeTail: (id) => { const tailId = String(id || ''); if (!tailId || String(state.activeStreamSessionId || state.activeSession?.id || '') !== tailId) return; resubscribeTerminalTail(); }, setTimeout, clearTimeout } }); // The ONE trigger state machine deps — how it opens the card and which session the detail view is showing. // The card answers through the ONE persisted outbox and subscribes on the ws; it repaints the detail view when an optimistic checkbox flip or a form outcome must show in the same frame.
  const REMOTE_OUTBOX_MESSAGE_TYPES = new Set(['session.send_message', 'memda.send_message']);
  const REMOTE_OUTBOX_CONTROL_TYPES = new Set(['session.select_choice', 'approval.respond', 'session.cancel_stream', 'session.submit_input', 'session.screen_keys', 'session.screen_text', 'session.screen_click']); // The three screen-input envelopes ride this same outbox, so pending/settled/refused are shared with every other source (single line: this file sits at its frozen size ceiling).
  const REMOTE_OUTBOX_TYPES = new Set([...REMOTE_OUTBOX_MESSAGE_TYPES, ...REMOTE_OUTBOX_CONTROL_TYPES]);
  // choice_read_unavailable means CTM could not read the terminal (a transient worker read
  // hiccup), not that there is no menu — it must retry. Checked BEFORE both
  // REMOTE_OUTBOX_NON_RETRYABLE_ERRORS and the /^choice/ prefix regex below, either of which would
  // otherwise classify any `choice*` code (including this one) as non-retryable. (Single line: this file sits at its frozen size ceiling.)
  const REMOTE_OUTBOX_RETRYABLE_ERRORS = new Set(['choice_read_unavailable']);
  const REMOTE_OUTBOX_NON_RETRYABLE_ERRORS = new Set([
    'choice_stale',
    'choice_prompt_not_found',
    'choice_option_not_found',
    'choice_verify_failed',
    'composer_empty',
    'invalid_choice',
    'approval_prompt_not_found',
    'invalid_approval_decision',
    'insufficient_scope',
    'remote_action_not_enabled',
    'session_not_live',
    'session_not_found',
    'unauthorized',
    'device_token_required',
    'device_mismatch',
  ]);
  const REMOTE_SUBMISSION_PENDING_STATUSES = new Set(['received', 'typed_to_pty', 'enter_sent', 'observing', 'launched_with_prompt']); // 'launched_with_prompt': a lane brief rode the launch argv — delivered, awaiting the agent, exactly the four above. Line kept single: this file sits AT its frozen size ceiling.
  const REMOTE_SUBMISSION_ATTENTION_STATUSES = new Set(['blocked', 'failed', window.CTMSendOutcome.SERVER_ATTENTION_STATUS]);
  // 'queued_by_agent' is a sent-class confirmation
  // too (the agent already has the echoed text queued for its next turn) --
  // without it here the mobile lane never treated a mid-turn echo confirmation
  // as accepted.
  const REMOTE_SUBMISSION_ACCEPTED_STATUSES = new Set(['accepted_by_terminal', 'durable_user_message_seen', 'response_started', 'queued_by_agent']);
  const REMOTE_SUBMISSION_DURABLE_STATUSES = new Set(['durable_user_message_seen']);
  const REMOTE_SUBMISSION_PROMPT_ECHO_MAX_AGE_MS = 30 * 60 * 1000;
  const TIMELINE_THUMBNAIL_CACHE_MAX_ENTRIES = 32;
  const TIMELINE_THUMBNAIL_CACHE_MAX_BYTES = 64 * 1024 * 1024;
  const STATUS_SCROLL_ANCHOR_SELECTOR = ['#status-content .session-row[data-open-session]', '#status-content [data-home-section]'].join(', ');
  const TIMELINE_SCROLL_ANCHOR_SELECTOR = ['.prompt-turn[data-mobile-turn-key]', '.review-msg[data-mobile-message-key]', '.message-row[data-mobile-message-key]', '.live-tail-row[data-mobile-turn-key]', '.terminal-tail-panel[data-mobile-turn-key]'].join(', ');
  const TIMELINE_THUMBNAIL_CACHE_MAX_ITEM_BYTES = 12 * 1024 * 1024;
  const SW_RELOAD_SESSION_KEY = 'ctm.mobile.swReloaded';
  const SW_RELOAD_SESSION_VALUE = MOBILE_ASSET_VERSION;
  // No code table of the app's own — the shared owner's narrow unacknowledged-command witness.
  const TRANSIENT_AUTH_RETRY_CODES = window.CTMMobilePrincipalAccess.TRANSIENT_AUTH_RETRY_CODES;
  const PHONE_OPTIONAL_HEALTH_SECTION_IDS = new Set(['memda_relay', 'push']);
  const MISSING_AUTH_CODES = globalThis.CTMPhoneBlockedState.MISSING_AUTH_CODES; // The vocabulary lives in public/m/phone-blocked-state.js (index.html loads it first); app.js only reads it, so no renderer here can spell its own "empty reason ⇒ not paired" fallback
  // Provider-context pattern sync follow-up: this
  // file's hand copy of the provider-context patterns had drifted from the server's (no
  // continuation/compaction rows, so a resume or compaction preamble painted as the owner's prompt).
  // There is ONE list now — the shared browser global public/js/core/provider-user-context-patterns.js
  // publishes (public/m/index.html loads it before this script).
  // isProviderGeneratedUserContext reads it at CALL time: a shell booted without the shared module
  // classifies on an empty list, never a throw.
  let mobileTimelineThumbnailCache = null;
  let appReloadChannel = null;
  function normalizeAppVersionInfo(info) {
    if (!info || typeof info !== 'object') return null;
    const version = String(info.version || '').trim();
    const buildId = String(info.buildId || '').trim();
    const product = String(info.product || 'create-memda').trim();
    const components = info.components && typeof info.components === 'object' ? {
      ctm: String(info.components.ctm || '').trim(),
      memda: String(info.components.memda || '').trim(),
    } : {};
    const assets = info.assets && typeof info.assets === 'object' ? {
      desktop: String(info.assets.desktop || '').trim(),
      mobile: String(info.assets.mobile || '').trim(),
    } : {};
    if (!version && !buildId) return null;
    return { version, buildId, product, components, assets };
  }

  function appVersionIdentity(info) {
    const normalized = normalizeAppVersionInfo(info);
    if (!normalized) return '';
    return normalized.buildId || `${normalized.product}:${normalized.version}:${normalized.components.ctm || ''}:${normalized.components.memda || ''}`;
  }

  function sameAppVersionIdentity(a, b) {
    const aid = appVersionIdentity(a);
    const bid = appVersionIdentity(b);
    return !!aid && !!bid && aid === bid;
  }

  function appSemanticIdentity(info) {
    const normalized = normalizeAppVersionInfo(info);
    if (!normalized) return '';
    return [
      normalized.product || '',
      normalized.version || '',
      normalized.components.ctm || '',
      normalized.components.memda || '',
    ].join(':');
  }

  function appClientAssetIdentity(info, surface) {
    const normalized = normalizeAppVersionInfo(info);
    if (!normalized) return '';
    return String(normalized.assets?.[surface] || '').trim();
  }

  function shouldPromptForClientReload(loadedInfo, latestInfo, surface) {
    const loaded = normalizeAppVersionInfo(loadedInfo);
    const latest = normalizeAppVersionInfo(latestInfo);
    if (!loaded || !latest) return false;
    const loadedSemantic = appSemanticIdentity(loaded);
    const latestSemantic = appSemanticIdentity(latest);
    if (loadedSemantic && latestSemantic && loadedSemantic !== latestSemantic) return true;
    const loadedAsset = appClientAssetIdentity(loaded, surface);
    const latestAsset = appClientAssetIdentity(latest, surface);
    return !!(loadedAsset && latestAsset && loadedAsset !== latestAsset);
  }

  function installedUpdateReloadCopy(loadedInfo, latestInfo) {
    const loaded = normalizeAppVersionInfo(loadedInfo) || {};
    const latest = normalizeAppVersionInfo(latestInfo) || {};
    const from = loaded.version ? `v${loaded.version}` : 'old UI';
    const to = latest.version ? `v${latest.version}` : 'the installed update';
    const sameVersion = !!(loaded.version && latest.version && loaded.version === latest.version);
    if (sameVersion) {
      return {
        title: 'Interface update ready',
        message: `Reload to use the latest CTM interface for ${to}.`,
      };
    }
    return {
      title: 'Update installed',
      message: `Reload to use ${to}. This page is still running ${from}.`,
    };
  }

  function initAppReloadChannel() {
    if (appReloadChannel || typeof BroadcastChannel === 'undefined') return appReloadChannel;
    try {
      appReloadChannel = new BroadcastChannel(APP_RELOAD_CHANNEL_NAME);
      appReloadChannel.onmessage = (event) => {
        const data = event?.data;
        if (!data || data.type !== 'reload-required') return;
        requestInstalledUpdateReload({
          server: data.server,
          reason: data.reason || 'peer-detected',
          source: 'broadcast',
          rebroadcast: false,
        });
      };
    } catch {
      appReloadChannel = null;
    }
    return appReloadChannel;
  }

  function broadcastInstalledUpdateReload(server, reason) {
    const channel = initAppReloadChannel();
    if (!channel) return;
    try {
      channel.postMessage({ type: 'reload-required', server, reason, at: Date.now() });
    } catch { /* expected: BroadcastChannel may close between capability check and send */ }
  }

  function handleServerHello(msg) {
    phoneModelPicker?.resetRequestCache?.();
    markHostReachable();
    const server = normalizeAppVersionInfo(msg?.appVersion);
    if (!server) return;
    if (!state.appRuntime.loaded) {
      state.appRuntime.loaded = server;
      state.appRuntime.latest = server;
      return;
    }
    state.appRuntime.latest = server;
    if (shouldPromptForClientReload(state.appRuntime.loaded, server, 'mobile')) {
      requestInstalledUpdateReload({ server, reason: 'server-version-changed', source: 'hello' });
    } else if (!sameAppVersionIdentity(state.appRuntime.loaded, server)) {
      state.appRuntime.loaded = server;
    }
  }

  function isEditableElement(el) {
    if (!el || el === document.body || el === document.documentElement) return false;
    if (el.isContentEditable) return true;
    const tag = String(el.tagName || '').toLowerCase();
    if (tag === 'textarea' || tag === 'input' || tag === 'select') return true;
    return el.getAttribute?.('role') === 'textbox';
  }

  function isMobileReloadUnsafe() {
    if (isEditableElement(document.activeElement)) return true;
    if (state.activeSession || state.activeTab === 'memda') return true;
    if (!$('send-menu')?.hidden) return true;
    for (const id of ['model-picker-sheet', 'queue-builder-sheet', 'new-session-sheet', 'worktree-finish-sheet']) {
      const sheet = $(id);
      if (sheet && !sheet.hidden) return true;
    }
    return false;
  }

  function showInstalledUpdateReloadBanner(server) {
    const banner = $('app-reload-banner');
    const title = $('app-reload-title');
    const msg = $('app-reload-msg');
    if (!banner) return;
    const loaded = state.appRuntime.loaded || {};
    const latest = normalizeAppVersionInfo(server) || state.appRuntime.latest || {};
    const copy = installedUpdateReloadCopy(loaded, latest);
    // × hidden until the app version changes (keyed by the latest version identity).
    const key = appVersionIdentity(latest) || copy.title;
    if (window.CtmNoticeDismiss?.isDismissed?.('app-reload', key)) { banner.hidden = true; return; }
    if (title) title.textContent = copy.title;
    if (msg) msg.textContent = copy.message;
    window.CTMSessionChrome?.mountNoticeDismiss?.(banner, { id: 'app-reload', key, label: copy.title, esc });
    banner.hidden = false;
  }

  // The phone half of the dead-adopted-host notice. Text and button come from the SAME policy module
  // the desktop banner uses (public/js/restart-banner-policy.js), so the two surfaces can never
  // disagree; the notice reuses the app-reload-banner styling rather than a second system.
  function hostDeadCopy(fact) {
    const policy = window.RestartBannerPolicy;
    if (policy && typeof policy.decideRestartBanner === 'function') {
      const decision = policy.decideRestartBanner({ hostDead: fact });
      return { text: decision.text, showButton: decision.actions.includes('resume') };
    }
    // Fail soft to the same strings if the policy script did not load (offline shell).
    const total = Math.max(0, Number(fact.sessionCount) || 0);
    const remaining = Math.max(0, Number(fact.remaining) || 0);
    return {
      text: remaining > 0
        ? `${total} sessions lost with their host. Resume ${remaining} sessions`
        : `${total} sessions lost with their host, ${total} resumed`,
      showButton: remaining > 0,
    };
  }

  function renderHostDeadBanner() {
    const banner = $('host-dead-banner');
    if (!banner) return null;
    const fact = state.hostDead;
    if (!fact || !fact.hostId) { banner.hidden = true; return null; }
    const copy = hostDeadCopy(fact);
    // × hidden until a different host/at fingerprint arrives (keyed by fact.fingerprint).
    if (window.CtmNoticeDismiss?.isDismissed?.('host-dead', fact.fingerprint)) { banner.hidden = true; return null; }
    const msg = $('host-dead-msg');
    if (msg) { msg.textContent = copy.text; msg.title = copy.text; }
    const btn = $('host-dead-resume-btn');
    if (btn) btn.hidden = !copy.showButton;
    window.CTMSessionChrome?.mountNoticeDismiss?.(banner, { id: 'host-dead', key: fact.fingerprint, label: copy.text, esc });
    banner.hidden = false;
    return copy;
  }

  function applyHostDead(msg) {
    const hostId = String((msg && msg.hostId) || '');
    if (!hostId) { state.hostDead = null; renderHostDeadBanner(); return null; }
    const sessionCount = Math.max(0, Number(msg.sessionCount) || 0);
    const resumedCount = Array.isArray(msg.resumed) ? msg.resumed.length : 0;
    state.hostDead = {
      hostId,
      at: Number(msg.at) || 0,
      reason: String((msg && msg.reason) || ''),
      sessionCount,
      remaining: Math.max(0, sessionCount - resumedCount),
      fingerprint: `${hostId}|${Number(msg.at) || 0}`,
    };
    renderHostDeadBanner();
    return state.hostDead;
  }

  function resumeHostDeadSessions() {
    const fact = state.hostDead;
    if (!fact || !fact.hostId) return Promise.resolve(null);
    return api('/api/sessions/resume-deferred', { method: 'POST', body: { hostId: fact.hostId } })
      .then((data) => {
        // The server re-broadcasts `host-dead` to every viewer after the drain; applyHostDead
        // renders that frame, so nothing is cleared locally (phone = desktop parity).
        return data;
      })
      .catch((err) => { toast(err?.message || 'Could not resume the lost sessions.', 'error'); return null; });
  }

  function requestInstalledUpdateReload(opts = {}) {
    const server = normalizeAppVersionInfo(opts.server) || state.appRuntime.latest;
    state.appRuntime.latest = server || state.appRuntime.latest;
    state.appRuntime.reloadRequired = true;
    state.appRuntime.reloadReason = opts.reason || 'app-updated';
    if (opts.rebroadcast !== false) broadcastInstalledUpdateReload(server, state.appRuntime.reloadReason);
    if (!isMobileReloadUnsafe()) {
      reloadForInstalledUpdate(opts.source || 'auto');
      return;
    }
    showInstalledUpdateReloadBanner(server);
  }

  function reloadForInstalledUpdate(source = 'button') {
    const detail = {
      source,
      reason: state.appRuntime.reloadReason || 'app-updated',
      loaded: state.appRuntime.loaded,
      latest: state.appRuntime.latest,
    };
    try { sessionStorage.setItem('ctm_mobile_app_update_reload', JSON.stringify({ ...detail, at: Date.now() })); } catch { /* expected: privacy mode may deny sessionStorage writes */ }
    if (typeof window.__ctmAppReload === 'function') {
      window.__ctmAppReload(detail);
      return;
    }
    location.reload();
  }

  window.__ctmMobileHandleServerHello = handleServerHello;
  window.__ctmMobileRequestInstalledUpdateReload = requestInstalledUpdateReload;
  window.__ctmMobileSetLoadedAppForTest = (info) => {
    state.appRuntime.loaded = normalizeAppVersionInfo(info);
  };
  window.__ctmMobileAppRuntime = state.appRuntime;
  window.__ctmMobileActiveSessionId = () => (state.activeSession && state.activeSession.id) || null;

  function isDetailOpen() {
    return !!$('detail-view')?.classList.contains('active');
  }

  function isDetailSplitLayout() {
    try {
      return !!(window.matchMedia && window.matchMedia(DETAIL_SPLIT_QUERY).matches);
    } catch { /* expected: matchMedia capability probe may be unavailable */
      return false;
    }
  }

  function setBackgroundInteractive(interactive) {
    const main = $('app-main');
    const nav = document.querySelector('.bottom-nav');
    if (interactive) {
      main?.removeAttribute('aria-hidden');
      nav?.removeAttribute('aria-hidden');
      if (main && 'inert' in main) main.inert = false;
      if (nav && 'inert' in nav) nav.inert = false;
      return;
    }
    main?.setAttribute('aria-hidden', 'true');
    nav?.setAttribute('aria-hidden', 'true');
    if (main && 'inert' in main) main.inert = true;
    if (nav && 'inert' in nav) nav.inert = true;
  }

  function syncDetailLayoutMode() {
    const split = isDetailSplitLayout();
    const detail = $('detail-view');
    document.documentElement.classList.toggle('detail-split-layout', split);
    document.body.classList.toggle('detail-split-layout', split);
    const open = isDetailOpen();
    document.documentElement.classList.toggle('detail-open', open);
    document.body.classList.toggle('detail-open', open);
    if (detail) {
      detail.setAttribute('role', split ? 'region' : 'dialog');
      detail.setAttribute('aria-modal', split ? 'false' : 'true');
    }
    if (!open) return;
    if (split) {
      unlockDetailBackgroundScroll();
      setBackgroundInteractive(true);
    } else {
      lockDetailBackgroundScroll();
    }
  }

  function activeTimelineBox() {
    // The MEMDA tab's own message box (#memda-messages) went away with
    // the phone session-card chat UI. Session detail is the only timeline this file
    // renders itself — the shared shell renders the chat timeline inside its own views.
    return $('detail-messages');
  }

  function activeComposerSurface(input = null) {
    // The MEMDA tab's own composer (#memda-input) is gone as well — the
    // shared shell owns the chat composer, and it is module-private. Session detail is
    // the only composer surface this file owns.
    void input;
    return 'detail';
  }

  function composerElement(kind, input = null) {
    const surface = activeComposerSurface(input);
    if (surface !== 'detail') return null;
    const ids = {
      input: 'detail-input',
      form: 'detail-composer',
      status: 'composer-status',
      attachments: 'composer-attachments',
      clear: 'detail-clear',
      send: 'detail-send',
      picker: 'mobile-skill-picker',
    };
    return $(ids[kind]);
  }

  function sanitizeThemeMode(mode) {
    mode = String(mode || '').toLowerCase();
    return mode === 'light' || mode === 'system' ? mode : 'dark';
  }

  function applyThemeMode(mode) {
    const clean = sanitizeThemeMode(mode);
    if (window.CTMMobileTheme && typeof window.CTMMobileTheme.apply === 'function') {
      window.CTMMobileTheme.apply(clean, true);
      return;
    }
    const resolved = clean === 'system' && window.matchMedia
      ? (window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark')
      : clean;
    document.documentElement.dataset.themeMode = clean;
    document.documentElement.dataset.theme = resolved;
    try { localStorage.setItem(THEME_STORAGE_KEY, clean); } catch { /* expected: privacy mode may deny localStorage writes */ }
  }

  async function loadThemePreference() {
    try {
      const data = await api('/api/settings?key=ui_theme_mode');
      if (data && data.value) applyThemeMode(data.value);
    } catch (_) {
      // The head bootstrap already applied the local cache or dark default.
    }
  }

  function esc(value) {
    if (window.escHtml) return window.escHtml(value);
    return String(value == null ? '' : value).replace(/[&<>"']/g, (ch) => ({
      '&': '&amp;',
      '<': '&lt;',
      '>': '&gt;',
      '"': '&quot;',
      "'": '&#39;',
    }[ch]));
  }

  function isComposerEditor(input) {
    return !!(input && input.isContentEditable);
  }

  function composerCursorToken(text, cursor) {
    const before = String(text || '').slice(0, Math.max(0, cursor || 0));
    const match = before.match(/(?:^|\s)(\S*)$/);
    return match ? match[1] : '';
  }

  function composerCurrentLine(text, cursor) {
    const before = String(text || '').slice(0, Math.max(0, cursor || 0));
    return before.slice(before.lastIndexOf('\n') + 1);
  }

  function composerShouldUseLiteralTextAssist(input) {
    if (!input) return false;
    const text = getComposerText(input);
    const selection = getComposerSelection(input);
    if (selection.start !== selection.end) return false;
    const triggerInfo = findSkillTriggerInText(text, selection.start, selection.end);
    if (triggerInfo) return true;
    const token = composerCursorToken(text, selection.start);
    const line = composerCurrentLine(text, selection.start);
    if (/^[$/][^\s]*$/.test(token)) return true;
    if (/^@[\w./-]*$/.test(token)) return true;
    if (/^--?[\w-]*$/.test(token)) return true;
    if (/^(https?:\/\/|[~./][\w./-]*|\w:[\\/])/.test(token)) return true;
    if (/^[\w.-]+\.[A-Za-z0-9_-]{1,8}$/.test(token)) return true;
    if (/`[^`]*$/.test(line) || /^\s*```/.test(line)) return true;
    if (/^\s*(git|npm|npx|pnpm|yarn|node|uv|python3?|pip|cargo|go|docker|kubectl|ssh|scp|rsync|claude|codex|rg|grep|sed|awk|curl)\b/.test(line)) return true;
    return false;
  }

  function applyComposerTextAssistMode(input = $('detail-input')) {
    const form = composerElement('form', input);
    if (form) {
      form.setAttribute('autocomplete', 'off');
      form.setAttribute('autocorrect', 'on');
      form.setAttribute('autocapitalize', 'sentences');
      form.setAttribute('spellcheck', 'true');
      form.spellcheck = true;
    }
    if (!input) return;
    const literal = composerShouldUseLiteralTextAssist(input);
    input.setAttribute('autocomplete', 'off');
    input.setAttribute('inputmode', 'text');
    input.setAttribute('enterkeyhint', 'send');
    input.setAttribute('data-form-type', 'other');
    input.setAttribute('data-text-assist', literal ? 'literal' : 'natural');
    input.setAttribute('autocorrect', literal ? 'off' : 'on');
    input.setAttribute('autocapitalize', literal ? 'none' : 'sentences');
    input.setAttribute('spellcheck', literal ? 'false' : 'true');
    input.spellcheck = !literal;
  }

  function configureComposerInput(input = $('detail-input')) {
    applyComposerTextAssistMode(input);
  }

  function composerEditorPlainText(input) {
    if (!input) return '';
    const out = [];
    const blockTags = new Set(['DIV', 'P', 'LI', 'PRE', 'SECTION', 'ARTICLE']);
    const endsWithNewline = () => out.length > 0 && /\n$/.test(out[out.length - 1]);
    const appendNewline = () => {
      if (out.length && !endsWithNewline()) out.push('\n');
    };
    const walk = (node, hasFollowingSibling = false) => {
      if (node.nodeType === Node.TEXT_NODE) {
        out.push(node.nodeValue || '');
        return;
      }
      if (node.nodeType !== Node.ELEMENT_NODE) return;
      const tag = node.tagName;
      if (tag === 'BR') {
        out.push('\n');
        return;
      }
      const isBlock = blockTags.has(tag);
      if (isBlock) appendNewline();
      node.childNodes.forEach((child, index) => walk(child, index < node.childNodes.length - 1));
      if (isBlock && hasFollowingSibling) appendNewline();
    };
    input.childNodes.forEach((child, index) => walk(child, index < input.childNodes.length - 1));
    return out.join('').replace(/\u00a0/g, ' ');
  }

  function getComposerText(input = $('detail-input')) {
    if (!input) return '';
    if (isComposerEditor(input)) return composerEditorPlainText(input);
    return String(input.value || '');
  }

  function getComposerSelection(input = $('detail-input')) {
    const text = getComposerText(input);
    if (!input) return { start: text.length, end: text.length };
    if (!isComposerEditor(input)) {
      const start = Number.isFinite(input.selectionStart) ? input.selectionStart : text.length;
      const end = Number.isFinite(input.selectionEnd) ? input.selectionEnd : start;
      return { start, end };
    }
    const selection = window.getSelection?.();
    if (!selection || selection.rangeCount === 0 || !input.contains(selection.anchorNode) || !input.contains(selection.focusNode)) {
      return { start: text.length, end: text.length };
    }
    const range = selection.getRangeAt(0);
    const startRange = document.createRange();
    startRange.selectNodeContents(input);
    startRange.setEnd(range.startContainer, range.startOffset);
    const endRange = document.createRange();
    endRange.selectNodeContents(input);
    endRange.setEnd(range.endContainer, range.endOffset);
    const clamp = (value) => Math.max(0, Math.min(text.length, value));
    return {
      start: clamp(startRange.toString().length),
      end: clamp(endRange.toString().length),
    };
  }

  function setComposerSelection(input, start, end = start) {
    if (!input) return;
    const text = getComposerText(input);
    const cleanStart = Math.max(0, Math.min(text.length, Number(start) || 0));
    const cleanEnd = Math.max(cleanStart, Math.min(text.length, Number(end) || cleanStart));
    if (!isComposerEditor(input)) {
      input.selectionStart = cleanStart;
      input.selectionEnd = cleanEnd;
      return;
    }
    input.textContent = text;
    const selection = window.getSelection?.();
    if (!selection) return;
    const range = document.createRange();
    if (!text.length) {
      range.setStart(input, 0);
      range.setEnd(input, 0);
    } else {
      const node = input.firstChild || input.appendChild(document.createTextNode(''));
      range.setStart(node, cleanStart);
      range.setEnd(node, cleanEnd);
    }
    selection.removeAllRanges();
    selection.addRange(range);
  }

  function setComposerText(text, opts = {}) {
    const input = opts.input || composerElement('input');
    if (!input) return;
    const value = String(text || '');
    if (isComposerEditor(input)) input.textContent = value;
    else input.value = value;
    if (opts.focus !== false) input.focus({ preventScroll: true });
    if (opts.cursor !== false) {
      const cursor = Number.isFinite(opts.cursor) ? opts.cursor : value.length;
      setComposerSelection(input, cursor, cursor);
    }
    applyComposerTextAssistMode(input);
  }

  function normalizeComposerEditor(input = $('detail-input')) {
    if (!isComposerEditor(input)) return;
    const selection = getComposerSelection(input);
    let text = getComposerText(input);
    if (text === '\n') text = '';
    const needsPlainText = input.childNodes.length > 1 || (input.firstChild && input.firstChild.nodeType !== Node.TEXT_NODE) || input.textContent !== text;
    if (!needsPlainText) return;
    input.textContent = text;
    setComposerSelection(input, selection.start, selection.end);
  }

  function dispatchComposerInput(input, inputType = 'insertText', data = '') {
    if (!input) return;
    try {
      input.dispatchEvent(new InputEvent('input', { bubbles: true, inputType, data }));
    } catch {
      input.dispatchEvent(new Event('input', { bubbles: true }));
    }
  }

  function insertComposerText(text, input = composerElement('input')) {
    if (!input) return;
    const insertion = String(text || '');
    const current = getComposerText(input);
    const selection = getComposerSelection(input);
    const next = current.slice(0, selection.start) + insertion + current.slice(selection.end);
    setComposerText(next, { cursor: selection.start + insertion.length });
    dispatchComposerInput(input, 'insertText', insertion);
  }

  function updateMobileViewportInset() {
    const vv = window.visualViewport;
    let offset = 0;
    if (vv && Number.isFinite(vv.height)) {
      const layoutHeight = window.innerHeight || document.documentElement.clientHeight || vv.height;
      offset = Math.max(0, Math.round(layoutHeight - vv.height - vv.offsetTop));
    }
    document.documentElement.style.setProperty('--mobile-keyboard-offset', `${offset}px`);
  }

  function lockDetailBackgroundScroll() {
    if (isDetailSplitLayout()) {
      setBackgroundInteractive(true);
      return;
    }
    if (state.detailScrollLock.locked) return;
    const scrollY = window.scrollY || document.documentElement.scrollTop || 0;
    state.detailScrollLock.locked = true;
    state.detailScrollLock.scrollY = scrollY;
    document.documentElement.classList.add('detail-sheet-open');
    document.body.classList.add('detail-sheet-open');
    document.body.style.position = 'fixed';
    document.body.style.top = `-${scrollY}px`;
    document.body.style.left = '0';
    document.body.style.right = '0';
    document.body.style.width = '100%';
    setBackgroundInteractive(false);
  }

  function unlockDetailBackgroundScroll() {
    if (!state.detailScrollLock.locked) return;
    const scrollY = state.detailScrollLock.scrollY || 0;
    state.detailScrollLock.locked = false;
    state.detailScrollLock.scrollY = 0;
    document.documentElement.classList.remove('detail-sheet-open');
    document.body.classList.remove('detail-sheet-open');
    document.body.style.position = '';
    document.body.style.top = '';
    document.body.style.left = '';
    document.body.style.right = '';
    document.body.style.width = '';
    setBackgroundInteractive(true);
    window.scrollTo(0, scrollY);
  }

  function setConnection(kind, text) {
    // The pill's only writer — a "reachable" verdict (live/secure) is downgraded to the FRESHNESS verdict, so neither markHostReachable nor the private-queue hook can show "Live"/"Verified" over pre-return tiles.
    let effectiveKind = kind, effectiveText = text;
    if (kind === 'live' || kind === 'secure' || text === 'Syncing') { const fv = freshnessVerdict(); if (fv.kind !== 'live') { effectiveKind = fv.kind === 'offline' ? 'offline' : 'stale'; effectiveText = fv.kind === 'offline' ? 'Offline' : fv.kind === 'updating' ? 'Updating…' : 'Stale'; } } // `text === 'Syncing'` is the refresh path's own write (app.js:4912) — on a return whose socket is still down it must read the VERDICT ("Updating…"), never a bare "Syncing"
    const { kind: connectionKind, label, needsAuth } = window.CtmReconnectPolicy.connectionPresentation(
      { kind: effectiveKind, text: effectiveText, authenticated: state.auth?.authenticated, edgeBlocked: isEdgeBlockedNow() });
    state.connection = connectionKind;
    // The relay's own liveness is the card's `relayState` — while it is down the
    // card keeps its last body, adds "Reconnecting…" and disables every guarded key until a fresh frame.
    globalThis.CTMPromptCard?.onRelayState?.(connectionKind === 'live' || connectionKind === 'secure' ? 'live' : 'down');
    const chip = $('connection-chip');
    if (!chip) return;
    chip.className = `connection-chip ${state.connection}`;
    chip.textContent = label;
    chip.dataset.action = needsAuth ? 'sign-in' : 'refresh';
    chip.setAttribute('aria-label', needsAuth ? `${label}. Open phone sign-in instructions.` : `Connection status: ${label}. Refresh.`);
    chip.title = needsAuth ? 'Open phone sign-in instructions' : 'Refresh connection status';
    returnReceipt.notePill(label); renderStatusFreshness(); // The receipt's pill timeline; the stale line + is-stale follow the same verdict
  }

  function liveConnectionKind() {
    if (!state.auth?.authenticated) return 'offline';
    // The passkey step-up is retired: there is no "secure"/"Verified" rung any
    // more, so an authenticated phone is simply `live` (the freshness verdict still owns the pill).
    return 'live';
  }

  function markHostReachable(text) {
    if (state.restart?.status === 'restarting') {
      const phoneRestart = globalThis.CTMPhoneRestart?.resolve?.(state); // A restart that came back is resolved to its receipt verdict, not silently cleared
      if (phoneRestart?.announce) toast(phoneRestart.announce); else if (!phoneRestart) state.restart = { status: 'idle', activeSessions: 0, message: '' }; // success is a toast, not a persistent notice
      if (state.activeTab === 'more') renderMore();
    }
    if (!state.auth?.authenticated) {
      if (!state.authActionReason) state.authActionReason = 'missing_token';
      setConnection('offline', 'Sign in');
      return;
    }
    state.authActionReason = '';
    clearTransientMobileAuth();
    setConnection(liveConnectionKind(), text || 'Live');
  }

  function responseErrorCode(payload, fallback = '') {
    return String(
      payload?.error ||
      payload?.code ||
      payload?.result?.error ||
      payload?.result?.code ||
      payload?.result?.result?.error ||
      payload?.result?.result?.code ||
      fallback ||
      ''
    );
  }

  function normalizedAuthErrorCode(value = '') {
    return String(value || '').trim().replace(/-/g, '_');
  }

  function responseAuthErrorCode(payload, fallback = '') {
    return normalizedAuthErrorCode(
      payload?.auth_error ||
      payload?.authError ||
      responseErrorCode(payload, fallback)
    );
  }

  // The private API's own `HTTP ${status}` fallback is turned into plain words — no phone surface paints a raw `HTTP <n>`.
  const HTTP_STATUS_FALLBACK_RE = /^HTTP\s+([1-5]\d\d)$/u;
  function responseErrorMessage(payload, fallback = '') {
    const resolved = String(payload?.message || payload?.result?.message || payload?.result?.result?.message
      || payload?.error || payload?.result?.error || payload?.result?.result?.error || fallback || '');
    const match = HTTP_STATUS_FALLBACK_RE.exec(resolved.trim());
    if (!match) return resolved;
    const status = Number(match[1]);
    if (status === 401 || status === 403) return 'This phone is not allowed to make that request.';
    if (status === 404) return 'That is no longer available.';
    if (status >= 500) return 'The server could not answer right now.';
    return 'That request was refused.';
  }

  function parseRetryAfterMs(value) {
    const raw = String(value || '').trim();
    if (!raw) return 0;
    if (/^\d+(\.\d+)?$/.test(raw)) {
      return Math.max(0, Math.ceil(Number(raw) * 1000));
    }
    const dateMs = Date.parse(raw);
    if (Number.isFinite(dateMs)) return Math.max(0, dateMs - Date.now());
    return 0;
  }

  function authRetryDelayMs(err, fallbackMs = 2200) {
    const retryAfterMs = Number(err?.retryAfterMs || 0);
    if (Number.isFinite(retryAfterMs) && retryAfterMs > 0) {
      return Math.min(30_000, Math.max(250, retryAfterMs));
    }
    return Math.max(250, Number(fallbackMs) || 2200);
  }

  // A 429 from the dev-tunnels edge is a tunnel-level block, not an app
  // error — record it (chip + notice + suppression window) on every api() response
  // before the owner-scoped private-API request decides what to throw.
  function edgeAwareFetch(fetchImpl) {
    if (typeof fetchImpl !== 'function') return null;
    return async (...args) => {
      const res = await fetchImpl(...args);
      recordEdgeBlockFromResponse(res);
      return res;
    };
  }

  async function api(path, options = {}) {
    if (!mobilePrivateApi) mobilePrivateApi = window.CTMMobilePrivateApi.createMobilePrivateApi({
      window, identityCache, getLease: () => (unleasedIdentityReadDepth > 0 ? null : mobilePrivateLease), isReady: () => mobilePrivateReady, getPreparationOperation: () => mobilePrivatePreparationOperation, privateLeaseCurrent,
      getRuntime: () => mobilePrivateStateRuntime, invalidate: (lease) => (lease && mobilePrivateStateRuntime?.isCurrent?.(lease) ? false : invalidateMobilePrivateState(lease)), invalidateVerifyReuse: (reason) => mobilePrivateScope?.invalidateVerifyReuse?.(reason), // (private-state-scope.js:844-849): a verify that could not READ (no response, status 0) leaves the scope ready and current — a transport miss, never an identity verdict, so the lease and the last list are KEPT (dimmed by the freshness verdict) and the caller's own error still fails that request; a real mismatch/instance change returns through the scope's rejectFor, which clears isCurrent FIRST, so it still tears the state down. An absent runtime tears down (fail-closed).
      privateRequestControllers, getRawPrincipalFetch: () => edgeAwareFetch(window.CTMMobilePrincipalAccess?.getRawFetch?.()),
      getFetch: () => edgeAwareFetch(fetch), responseErrorMessage, parseRetryAfterMs, getLinkRtoMs: () => { const liveness = wsLiveness.snapshot(); return liveness.srttMs > 0 ? liveness.srttMs + Math.max(100, 4 * liveness.rttvarMs) : null; }, // The phone's default read deadline is derived from this RTO — srttMs + max(RTO_MIN_VARIANCE_MS, 4·rttvarMs) (RFC 6298, public/m/reconnect-policy.js), or null before the first pong. Appended to an existing line, net 0 (public/m/app.js is line-frozen).
      handleMobileAuthError: (err, lease) => { if (lease && !privateLeaseCurrent(lease)) throw privateScopeChangedError(); handleMobileAuthError(err); }, noteActionAuthRefusal: (err, lease) => globalThis.CTMPhoneBlockedState.noteActionAuthRefusal(err, { selfInstanceId: phoneSelfOriginRow().instanceId, verifyOnce: () => verifyMobileAuthIdentity({ reason: 'action_401' }) }), // An action's own refusal is judged by its card, never the page-level recovery (app.js is line-frozen: appended, net 0)
      privateScopeChangedError, privateVerifyUnavailableError: () => window.CTMMobileTranscriptRetry.privateVerifyUnavailableError(), // The transient identity-verify failure lives in public/m/transcript-retry.js (app.js is line-frozen)
    });
    const startedMs = Date.now();
    // A caller may declare its /api/auth/me read an UNLEASED probe (`options.unleasedIdentityRead`).
    // The re-preparation asks who this phone is NOW while the lease it is about to replace stays attached
    // on screen, so the probe must not carry that lease — private-api.js's identity-mismatch guard is
    // a steady-state protection, and scoped to the stale lease it turns every genuine identity change into
    // `private_scope_changed`. The transport reads the lease synchronously in its prologue, BEFORE its first
    // await, so the flag is held for exactly that prologue: no concurrent api() call can observe it.
    let pending;
    if (options.unleasedIdentityRead === true) {
      const probeOptions = { ...options }; delete probeOptions.unleasedIdentityRead;
      unleasedIdentityReadDepth += 1;
      try { pending = mobilePrivateApi.request(path, probeOptions); } finally { unleasedIdentityReadDepth -= 1; }
    } else pending = mobilePrivateApi.request(path, options);
    try { // The receipt's request timing — one bounded entry per api() call while a return is open
      const result = await pending; returnReceipt.noteRequest({ path: String(path || '').split('?')[0], startMs: startedMs, endMs: Date.now(), status: null, error: null }); return result; } catch (err) {
      // A failed api() already carries `status` and a body-derived `code`, but the
      // parsed JSON is named `payload`; the child viewer's safeErrorText reads `body`. Attach the ONE
      // parsed object under that name too, and change nothing else about the error.
      if (err && typeof err === 'object' && err.body === undefined && err.payload !== undefined) err.body = err.payload;
      returnReceipt.noteRequest({ path: String(path || '').split('?')[0], startMs: startedMs, endMs: Date.now(), status: Number.isFinite(Number(err?.status)) ? Number(err.status) : null, error: String(err?.code || err?.message || 'error').slice(0, 120) }); // The failure outcome of the same entry
      throw err;
    }
  }

  // Operator stop (phone half): the shared module owns the sheet and the per-task Stop control; this app supplies the detail view's own card and its ONE authenticated request path (never a raw fetch).
  window.BackgroundWork?.installPhoneStop?.({ request: (path, options) => api(path, options), currentCard: () => (state.activeSession ? displayStatusCard(state.activeSession) : null) });
  window.CTMMobileUpdateNotice?.install?.({ request: (path, options) => api(path, options), container: () => $('update-notice-host') }); window.CtmPhoneOwnerAsks?.install?.({ request: (path, options) => api(path, options), container: () => $('owner-asks-host'), repaint: () => renderStatus(), openSession: (sessionId) => openDetail(sessionId), runAuthorizedAction: (...args) => privateQueueActions.runMutation(...args) }); window.CTMRelayLinkStatus?.install?.({ element: () => $('composer-status'), machineOf: () => phoneMachineFacts(state.activeSession).machine, labelFor: (id) => phoneMachineDisplayName(id) }); window.CTMDesktopPairingCard?.installDesktopPairingCard?.({ request: (path, options) => api(path, options), container: () => $('desktop-pairing-host') }); // The phone's one-line relay link status — its deps only, appended net 0 (app.js is line-frozen) // The phone's owner-ask inbox — the app hands it the ONE authenticated request path and its own open-session path (app.js is line-frozen: appended, net 0) // The phone's browser-pairing approval cards — the same authenticated request path, appended net 0 (app.js is line-frozen)

  function privateScopeChangedError() {
    return Object.assign(new Error('Private phone data is paused. Verify this phone and CTM identity, then retry.'), { code: 'private_scope_changed' });
  }

  // Shared by api() and the paged model loader.
  function handleMobileAuthError(err) {
    err.code = err.code || responseErrorCode(err.payload, err.message);
    if (err.code === 'private_scope_changed') return;
    const verdict = mobileAuthRecovery.signalVerdict(err);
    const ownerCode = /^[a-z0-9_]{1,64}$/u.test(String(err.code || '')) && String(err.code).startsWith('owner_');
    if (window.CTMMobilePrincipalAccess?.isOwnerActive?.() || ownerCode) {
      window.CTMMobilePrincipalAccess.handleAuthFailure({ status: err.status, code: err.code });
      return;
    }
    if (err.code === 'ip_locked') {
      state.authActionReason = 'ip_locked';
      setConnection('offline', 'Locked');
      if (!mobilePrivateLease) preparationRetry.schedule(Math.max(250, Number(err.payload?.retryAfterMs) || 60_000));
    } else if (verdict?.kind === 'verify') {
      verifyMobileAuthIdentity(err); // ONE raw identity read resolves an ambiguous 401.
    } else if (verdict?.kind !== 'denied' && isRetryableMobileAuthSignal(err)) {
      holdTransientMobileAuth(err);
    } else if (verdict?.kind !== 'denied' && shouldHoldMissingMobileAuth(err)) {
      holdMissingMobileAuth(err);
    }
  }

  // Classification and the ONE raw identity verification live in the shared owner.
  const mobileAuthRecovery = window.CTMMobilePrincipalAccess.createMobileAuthRecoveryAdapter({
    window,
    getPolicy: () => window.CTMAuthRecoveryPolicy || null,
    verify: () => window.CTMMobilePrincipalAccess.verifyIdentity(),
    isOwnerPrincipal: () => window.CTMMobilePrincipalAccess?.isOwnerActive?.() === true,
    record: (event, fields) => recordAuthRecovery(event, fields),
    // The capture is ALWAYS a wrapper (even "no lease yet") and compared exactly, so a read
    // started before a lease existed cannot retire the identity adopted after it.
    getLease: () => ({ lease: mobilePrivateLease }),
    isLeaseCurrent: (captured) => window.CTMMobilePrincipalAccess.isMobileLeaseCurrent(
      captured, mobilePrivateLease, !!mobilePrivateLease && privateLeaseCurrent(mobilePrivateLease)),
    isResultCurrent: (result) => (typeof window.CTMMobilePrincipalAccess?.isIdentityCurrent === 'function'
      ? window.CTMMobilePrincipalAccess.isIdentityCurrent(result) === true : result?.stale !== true),
    actions: {
      // The credential is alive — reconnect, never re-pair and never sign out.
      authenticated: () => { setConnection('stale', 'Reconnecting'); if (!isWsConnectingOrOpen(state.ws)) scheduleWsReconnect('auth_verified', 1800); },
      ownerRequired: (code) => mobileOwnerAuthRequired({ code: code || 'owner_session_expired' }),
      retry: (code) => { if (!isEdgeBlockedNow()) setConnection('stale', 'Retrying'); scheduleWsReconnect('auth_retry', authRetryDelayMs({ code })); },
      missing: (code) => holdMissingMobileAuth({ status: 401, code: code || 'missing_token', payload: { error: 'unauthorized', auth_error: code || 'missing_token' } }),
      refused: (code) => beginMobileAuthRecovery({ status: 401, code: code || 'token_revoked', payload: { error: 'unauthorized', auth_error: code || 'token_revoked' } }),
    },
  });

  function isTransientMobileAuthError(err) {
    return shouldRetryMobileAuth(err);
  }

  function shouldRetryMobileAuth(err) { return mobileAuthRecovery.shouldRetry(err); }
  // Connection-level retry (transport/429/5xx); the outbox keeps the narrower witness above.
  function isRetryableMobileAuthSignal(err) { return mobileAuthRecovery.signalVerdict(err)?.kind === 'retry'; }
  function shouldHoldMissingMobileAuth(err) { return mobileAuthRecovery.shouldHoldMissing(err); }
  function isMobileAuthClose(event) { return mobileAuthRecovery.isAuthClose(event); }
  function wsAuthCloseCode(event) { return mobileAuthRecovery.closeCode(event); }
  function verifyMobileAuthIdentity(reason = {}) { return mobileAuthRecovery.verifyOnce(reason); }

  function clearTransientMobileAuth() {
    state.transientAuth = null;
    state.edgeCheck = null; // A read that succeeded ends the episode, so the relay probe (and its card) starts fresh next time
    mobileTransientAuthNotified = false;
  }

  let mobileAuthRecoveryStarted = false;
  let mobileMissingAuthNotified = false;
  let mobileTransientAuthNotified = false;
  function beginMobileAuthRecovery(err) {
    if (mobileAuthRecoveryStarted) return;
    mobileAuthRecoveryStarted = true;
    overlayNavigation.beginDeparture();
    if (mobilePrivateLease) invalidateMobilePrivateState(mobilePrivateLease);
    const code = responseAuthErrorCode(err?.payload, err?.code || err?.message || 'auth_required') || 'auth_required';
    state.authActionReason = code;
    state.auth = null;
    purgeMobileAppCaches();
    setConnection('offline', 'Sign in');
    toast('This phone session is signed out. Pair again from the computer running CTM.');
    // Automatic recovery never POSTs logout-local; navigating is the whole response.
    recordAuthRecovery('automatic-recovery', { code });
    const target = new URL('/m/claim', window.location.origin);
    target.searchParams.set('reason', code);
    recordAuthRecovery('navigate', { code });
    overlayNavigation.navigate(target.toString());
  }

  function mobileOwnerAuthRequired(failure = {}) {
    overlayNavigation.beginDeparture();
    const code = /^[a-z0-9_]{1,64}$/u.test(String(failure.code || '')) ? failure.code : 'owner_session_expired';
    if (mobilePrivateLease) invalidateMobilePrivateState(mobilePrivateLease);
    state.authActionReason = code;
    purgeMobileAppCaches();
    setConnection('offline', 'Sign in');
    overlayNavigation.navigate(`/owner-login.html?code=${encodeURIComponent(code)}&return_to=%2F`);
  }

  function mobileOwnerRetryableFailure(failure = {}) {
    state.authActionReason = /^[a-z0-9_]{1,64}$/u.test(String(failure.code || '')) ? failure.code : 'owner_auth_unavailable';
    if (!isEdgeBlockedNow()) setConnection('stale', 'Retrying');
    if (!mobilePrivateLease) preparationRetry.schedule(2200);
  }

  function holdMissingMobileAuth(err) {
    const code = responseAuthErrorCode(err?.payload, err?.code || err?.message || '') || 'missing_token';
    if (mobilePrivateLease) invalidateMobilePrivateState(mobilePrivateLease);
    state.authActionReason = code;
    state.auth = null;
    state.cacheBlockedByAuth = !!(state.sessionsFromCache && state.sessions.length);
    purgeMobileAppCaches({ keepVisibleState: true });
    setConnection('offline', 'Sign in');
    const message = 'No CTM phone token was sent for this URL. Open the paired phone URL or pair this origin from the computer running CTM.';
    if (!mobileMissingAuthNotified) {
      mobileMissingAuthNotified = true;
      toast(message);
    }
    if (err && (!err.message || MISSING_AUTH_CODES.has(normalizedAuthErrorCode(err.message)))) {
      err.message = message;
    }
    render();
  }

  function holdTransientMobileAuth(err) {
    const code = responseAuthErrorCode(err?.payload, err?.code || err?.message || '') || 'device_token_lookup_failed';
    state.authActionReason = code;
    if (!isEdgeBlockedNow()) setConnection('stale', 'Retrying');
    const retryDelayMs = authRetryDelayMs(err);
    state.transientAuth = {
      code, transport: !(Number(err?.status) > 0), // No HTTP status at all means the transport never answered (a relay edge TCP close) — never an auth verdict, so the notice may not claim one
      message: MOBILE_TRANSIENT_AUTH_MESSAGE,
      seenAt: Date.now(),
      retryAfterMs: retryDelayMs,
      nextRetryAt: Date.now() + retryDelayMs,
    };
    if (!mobileTransientAuthNotified) {
      mobileTransientAuthNotified = true;
      // The status/detail panes render the retry notice inline. Reusing toast()
      // would overwrite the connection chip and then restore it to Live while
      // CTM is still retrying the token lookup.
    }
    if (mobilePrivateLease) scheduleRefresh(retryDelayMs);
    else preparationRetry.schedule(retryDelayMs);
    if (state.transientAuth.transport) globalThis.CTMReachabilityNotice?.armEdgeCheckOnTransportFailure?.({ state, locationLike: location, render, setConnection, reportError: (err) => window.ClientErrors.report('mobile-relay-edge-check', err), fetchImpl: window.fetch.bind(window) }); // A transport failure may be the relay EDGE refusing us — probe its apex once (the module owns it) and let the card name the real cause
  }

  function transientAuthRetryError(status, payload, fallback = '') {
    const code = responseAuthErrorCode(payload, fallback) || 'device_token_lookup_failed';
    const err = new Error(responseErrorMessage(payload, 'Temporary CTM auth lookup failure.'));
    err.status = status || 503;
    err.payload = payload || { error: 'unauthorized', auth_error: code, retryable: true };
    err.code = responseErrorCode(payload, code);
    err.retryAfterMs = 2200;
    return err;
  }

  // The dev-tunnels edge answers every request with 429 while the tunnel is
  // quota-blocked. Record the block (headers -> blocked_until), park the connection
  // chip + notice, and suppress every fetch/connect path until the unblock timer fires.
  function recordEdgeBlockFromResponse(res) {
    if (!res || res.status !== 429) return false;
    return applyEdgeBlockFromHeaders((name) => res.headers.get(name));
  }

  function delayMs(ms) {
    return new Promise((resolve) => setTimeout(resolve, Math.max(0, Number(ms) || 0)));
  }

  async function recoverTransientMobileAuthForAction(err, lease = mobilePrivateLease) {
    if (!privateLeaseCurrent(lease)) throw privateScopeChangedError();
    if (!shouldRetryMobileAuth(err)) return false;
    holdTransientMobileAuth(err);
    await delayMs(authRetryDelayMs(err));
    if (!privateLeaseCurrent(lease)) throw privateScopeChangedError();
    try {
      await refresh();
    } catch (refreshError) {
      if (!privateLeaseCurrent(lease)) throw privateScopeChangedError();
      if (refreshError?.code === 'private_scope_changed') throw refreshError;
    }
    if (!privateLeaseCurrent(lease)) throw privateScopeChangedError();
    return !!state.auth?.authenticated && !state.transientAuth;
  }

  function mobileAuthPageUrl(reason = 'missing_token') {
    const target = new URL('/m/claim', window.location.origin);
    target.searchParams.set('reason', reason || 'missing_token');
    return target.toString();
  }

  function openMobileAuthPage(reason = '') {
    overlayNavigation.navigate(mobileAuthPageUrl(reason || state.authActionReason || 'missing_token'));
  }

  function ageLabel(value) {
    const ms = value ? Date.parse(value) || Number(value) || 0 : 0;
    if (!ms) return '';
    const age = Math.max(0, Date.now() - ms);
    if (age < 60_000) return 'now';
    const minutes = Math.round(age / 60_000);
    if (minutes < 60) return `${minutes}m`;
    const hours = Math.round(minutes / 60);
    if (hours < 48) return `${hours}h`;
    return `${Math.round(hours / 24)}d`;
  }

  function observedTimeMs(value) {
    if (value === null || value === undefined || value === '') return 0;
    if (typeof value === 'number' && Number.isFinite(value)) return value > 0 ? value : 0;
    const parsed = Date.parse(String(value));
    if (Number.isFinite(parsed)) return parsed > 0 ? parsed : 0;
    const numeric = Number(value);
    return Number.isFinite(numeric) && numeric > 0 ? numeric : 0;
  }

  function sessionAgentOutputMs(card) {
    return observedTimeMs(
      card?.lastAgentOutputAt
      || card?.agentOutputAt
      || card?.lastPtyActivity
      || card?.progressUpdatedAt
      || card?.progress?.updatedAt
      || card?.lastActivity
      || card?.updatedAt
      || card?.modifiedAt
    );
  }

  function saveDismissedStatusCards() {
    return mobilePrivateCache?.saveDismissedStatusCards() || false;
  }

  function loadDismissedStatusCards() {
    return mobilePrivateCache?.loadDismissedStatusCards() || false;
  }

  function sessionDismissRecord(card) {
    const id = String(card?.id || card?.sessionId || '').trim();
    return id ? state.dismissedStatusCards.get(id) || null : null;
  }

  function sessionDismissClearedByOutput(card, record = sessionDismissRecord(card)) {
    void card;
    void record;
    return false;
  }

  function reconcileDismissedStatusCards(sessions = state.sessions) {
    if (!state.dismissedStatusCards.size) return false;
    const list = Array.isArray(sessions) ? sessions : [];
    const byId = new Map(list.map((card) => [String(card?.id || card?.sessionId || ''), card]).filter(([id]) => id));
    let changed = false;
    for (const [sessionId, record] of Array.from(state.dismissedStatusCards.entries())) {
      const card = byId.get(sessionId);
      if (!card) {
        state.dismissedStatusCards.delete(sessionId);
        changed = true;
        continue;
      }
      const serverDismissed = !!(card.dismissedToIdle || card.dismissedToReady || card.attentionDismissedActive || card.attention_dismissed_active);
      if (!serverDismissed && !statusManuallyDismissibleCard(card)) {
        state.dismissedStatusCards.delete(sessionId);
        changed = true;
      }
    }
    if (changed) saveDismissedStatusCards();
    return changed;
  }

  // A row's home bucket: the one computed by applyVerdictToCard, else derived on the spot (placeholder cards).
  function cardBucket(card) {
    if (card && card.bucket) return card.bucket;
    return SessionHomeBuckets.bucketForRow(card || {}, Date.now()).bucket;
  }

  function statusManuallyDismissibleCard(card) {
    return cardBucket(card) === 'needs_you';
  }

  // The ONE place a phone row's bucket is computed (status lint: phone-lane-assign).
  // The server's verdictAt orders every status write. A verdict older than the stored one, or one with no
  // stamp while the card has one, leaves status alone. Display-only callers pass Number.MAX_SAFE_INTEGER.
  function verdictAccepted(card, verdictAt) {
    const storedAt = Number(card?.verdictAt) || 0;
    const incomingAt = Number(verdictAt) || 0;
    if (!storedAt) return true;
    if (!incomingAt) return false;
    return incomingAt >= storedAt;
  }

  function applyVerdictToCard(card, verdict /* { status, statusReason, verdictAt } | null */, now = Date.now()) {
    if (!card || typeof card !== 'object') return card;
    if (verdict && verdictAccepted(card, verdict.verdictAt)) {
      card.status = verdict.status;
      card.statusReason = verdict.statusReason === undefined ? '' : verdict.statusReason;
      const incomingAt = Number(verdict.verdictAt) || 0;
      if (incomingAt && incomingAt !== Number.MAX_SAFE_INTEGER) card.verdictAt = incomingAt;
    }
    card.bucket = SessionHomeBuckets.bucketForRow(card, now).bucket;
    return card;
  }

  function applyDismissedStatusCard(card) {
    if (!card || !card.id) return card;
    const serverDismissed = !!(card.dismissedToIdle || card.dismissedToReady || card.attentionDismissedActive || card.attention_dismissed_active);
    const hasServerAttentionState = card.attentionDismissedActive !== undefined ||
      card.attention_dismissed_active !== undefined ||
      card.attentionDismissedAt !== undefined ||
      card.attention_dismissed_at !== undefined ||
      card.lastUserPromptInputAt !== undefined ||
      card.last_user_prompt_input_at !== undefined;
    if (hasServerAttentionState && !serverDismissed) {
      const id = String(card.id || card.sessionId || '').trim();
      if (id && state.dismissedStatusCards.delete(id)) saveDismissedStatusCards();
      return card;
    }
    const record = sessionDismissRecord(card);
    if (!serverDismissed && !record) return card;
    const evidence = Array.isArray(card.evidence) ? card.evidence.slice() : [];
    if (!evidence.some((item) => String(item || '').toLowerCase() === 'dismissed')) evidence.unshift('dismissed');
    return applyVerdictToCard({
      ...card,
      actionLabel: 'Open',
      actionKind: '',
      evidence: evidence.slice(0, 5),
      dismissedToReady: true,
      dismissedToIdle: true,
      attentionDismissedActive: true,
      dismissedAt: observedTimeMs(card.attentionDismissedAt || card.attention_dismissed_at) || observedTimeMs(record?.dismissedAt),
    }, { status: 'idle', statusReason: card.statusReason, verdictAt: Number.MAX_SAFE_INTEGER }); // display copy, never stored
  }

  function applyCachedStatusCard(card) {
    if (!state.sessionsFromCache || state.sessionsLoaded || !card || !card.id || !card._fromCachedSnapshot || card.dismissedToIdle || card.dismissedToReady) return card;
    if (!['running', 'needs_you'].includes(cardBucket(card))) return card;
    const evidence = Array.isArray(card.evidence) ? card.evidence.slice() : [];
    if (!evidence.some((item) => String(item || '').toLowerCase() === 'cached')) evidence.unshift('cached');
    return applyVerdictToCard({
      ...card,
      actionLabel: 'Open',
      actionKind: '',
      evidence: evidence.slice(0, 5),
      cachedStatusPreview: true,
    }, { status: 'cached', statusReason: card.statusReason, verdictAt: Number.MAX_SAFE_INTEGER }); // display copy, never stored
  }

  function visibleStatusSessions(sessions = state.sessions) {
    reconcileDismissedStatusCards(sessions);
    return (sessions || []).map(displayStatusCard);
  }

  // The card as the user sees it. The home list and the session screen both read through this one mapping.
  function displayStatusCard(card) {
    return applyCachedStatusCard(applyDismissedStatusCard(card));
  }

  function relativeAgeText(value, fallback = '') {
    const label = ageLabel(value);
    if (!label) return fallback;
    return label === 'now' ? 'now' : `${label} ago`;
  }

  function compactPath(path) {
    const text = globalThis.CtmFsPath?.shortenHome(String(path || ''), globalThis.CtmFsPath?.flavorForPath(path)) ?? String(path || '');
    if (text.length <= 38) return text;
    return `...${text.slice(-35)}`;
  }

  function basename(path) {
    return globalThis.CtmFsPath?.baseName(String(path || ''), globalThis.CtmFsPath?.flavorForPath(path)) || 'Document';
  }

  function mobileMarkdownToSafeHtml(markdown) {
    const text = String(markdown || '');
    try {
      if (typeof marked !== 'undefined' && typeof marked.parse === 'function' && typeof DOMPurify !== 'undefined') {
        return DOMPurify.sanitize(marked.parse(text, { breaks: true, gfm: true }));
      }
    } catch (_) {}
    return esc(text).replace(/\n/g, '<br>');
  }

  function mobileDocumentContext() {
    const card = state.activeSession || {};
    return {
      sessionId: card.id || state.detail.sessionId || state.docViewer.sessionId || '', machine: phoneMachineFacts(card).machine || state.docViewer.machine || '',
      cwd: card.cwd || card.project || card.projectPath || card.project_path || card.worktree_path || card.worktreeStatus?.worktreePath || state.docViewer.cwd || '',
    };
  }

  function stripAnsi(value) {
    return String(value || '').replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '');
  }

  function compactPreview(value, max = 120) {
    const text = stripAnsi(value)
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean)
      .join(' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (!text) return 'Waiting for live terminal output.';
    if (text.length <= max) return text;
    return `${text.slice(0, Math.max(0, max - 1)).trimEnd()}...`;
  }

  const AI_PROVIDER_LABELS = {
    anthropic: 'Anthropic',
    openai: 'OpenAI',
    google: 'Google',
    deepseek: 'DeepSeek',
    moonshot: 'Kimi',
    ollama: 'Ollama',
    mlx: 'MLX',
    openrouter: 'OpenRouter',
    zai: 'Z.AI',
    xai: 'xAI',
    memda: 'Memda',
    cursor: 'Cursor',
  };

  function providerKey(value) {
    const text = String(value || '').trim().toLowerCase().replace(/_/g, '-');
    if (!text) return '';
    if (['anthropic', 'claude', 'claude-code', 'claude-desktop'].includes(text)) return 'anthropic';
    if (['openai', 'codex', 'chatgpt'].includes(text)) return 'openai';
    if (['google', 'gemini', 'gemini-cli', 'vertex', 'vertex-ai'].includes(text)) return 'google';
    if (['deepseek', 'deep-seek'].includes(text)) return 'deepseek';
    if (['moonshot', 'moonshot-ai', 'kimi', 'kimi-k2'].includes(text)) return 'moonshot';
    if (['zai', 'z-ai', 'zhipu', 'zhipu-ai'].includes(text)) return 'zai';
    if (['ollama', 'mlx', 'openrouter', 'xai'].includes(text)) return text;
    if (['memda', 'memda'].includes(text)) return 'memda';
    if (['cursor', 'cursor-agent', 'cursor-cli'].includes(text)) return 'cursor';
    if (['shell', 'terminal', 'local'].includes(text)) return '';
    return '';
  }

  function inferProviderFromModel(model) {
    const text = String(model || '').trim().toLowerCase();
    if (!text) return '';
    const prefix = text.match(/^([a-z][a-z0-9_-]+)[/:]/);
    if (prefix) {
      const normalized = providerKey(prefix[1]);
      if (normalized) return normalized;
    }
    if (/^(claude-|opus\b|sonnet\b|haiku\b)/.test(text)) return 'anthropic';
    if (/^(gpt-|o[1-9]|chatgpt|codex)/.test(text)) return 'openai';
    if (/^(gemini-|text-embedding-)/.test(text)) return 'google';
    if (/^deepseek-/.test(text)) return 'deepseek';
    if (/^(kimi-|moonshot-)/.test(text)) return 'moonshot';
    if (/^(ollama:|llama|mistral|qwen|phi|gemma)/.test(text)) return 'ollama';
    if (/^mlx[:/-]/.test(text)) return 'mlx';
    if (/^grok[-/]/.test(text)) return 'xai';
    return '';
  }

  function sessionAiProviderKey(card) {
    const displayProvider = providerKey(card.provider || card.agentProvider || card.ownerProvider);
    if (displayProvider) return displayProvider;
    // A Memda-owned session (coding or chat) is a Memda session regardless of the
    // underlying model. Its model is usually an Anthropic id (claude-sonnet-*), so the
    // inferProviderFromModel() fallback below would mislabel it "Anthropic" — mirror the
    // server's precedence in session-standup.inferSessionModelProvider(): ownership wins
    // over raw model inference.
    if (isMemdaOwnedSession(card)) return 'memda';
    const explicit = providerKey(card.modelProvider || card.model_provider || card.providerType || card.llmProvider);
    if (explicit) return explicit;
    const fromModel = inferProviderFromModel(card.model_id || card.model);
    if (fromModel) return fromModel;
    return providerKey(card.agent || card.agentType || card.type);
  }

  function providerLabel(key) {
    return AI_PROVIDER_LABELS[key] || (key ? key.replace(/(^|-)([a-z])/g, (_, sep, ch) => (sep ? ' ' : '') + ch.toUpperCase()) : '');
  }

  function modelDisplayLabel(model) {
    if (window.CtmModelChip && typeof window.CtmModelChip.prettyModelName === 'function') {
      return window.CtmModelChip.prettyModelName(model);
    }
    // Fallback only: window.CtmModelChip must be present since model-chip-label.js
    // is loaded as a <script> tag on this page.
    return String(model || '')
      .replace(/@\d{6,8}\b/g, '')
      .replace(/^[a-z][a-z0-9_-]+[:/]/i, '')
      .replace(/\s+/g, ' ')
      .trim();
  }

  // A generic card's model chip is the SHARED owner/ledger-qualified label (the same presenter
  // the header and the sheet read) — never the raw card.model. Without the shared resolver a carrier
  // declaring ANY authority field fails closed; a legacy card keeps its raw label.
  function cardModelChip(card) {
    const raw = card && card.model ? modelDisplayLabel(card.model) : ''; const routeDecision = (card && (card.worker_route_decision || (card.meta && card.meta.worker_route_decision))) || null; // The routed worker's compact route decision (the payload meta field); a card without one keeps the plain chip. worker-tree.js#routedWorkerModelChipAttrs decides, on the RAW card.model; a phone card carries no lead meta, so only a recorded champion can mark it off-pick
    const shared = window.CTMCodingModelPresentation;
    if (shared && typeof shared.cardModelLabel === 'function') {
      const qualified = shared.cardModelLabel(card, raw, modelDisplayLabel);
      return (qualified ? `<span${routedWorkerModelChipAttrs(routeDecision, null, card && card.model, esc)}>${esc(qualified)}</span>` : '');
    }
    const declares = (source) => !!source
      && ['model_owner', 'model_observation_health', 'model_switch_event'].some((key) => Object.hasOwn(source, key));
    if (declares(card) || declares(card && card.meta)) return '';
    return (raw ? `<span${routedWorkerModelChipAttrs(routeDecision, null, card && card.model, esc)}>${esc(raw)}</span>` : '');
  }

  function modelProviderLabel(provider) {
    const key = providerKey(provider);
    if (key === 'anthropic') return 'Claude';
    if (key === 'openai') return 'GPT';
    return providerLabel(key);
  }

  function modelButtonLabel(card) {
    const provider = providerKey(card?.memda_model_provider || card?.model_provider || card?.modelProvider || card?.providerType || '');
    const model = modelDisplayLabel(card?.memda_model_id || card?.model_id || card?.model || '');
    const providerText = modelProviderLabel(provider);
    if (providerText && model) return `${providerText} · ${model}`;
    if (model) return model;
    return 'Auto model';
  }

  function modelButtonShortLabel(card) {
    const provider = providerKey(card?.memda_model_provider || card?.model_provider || card?.modelProvider || card?.providerType || '');
    if (provider === 'anthropic') return 'Claude';
    if (provider === 'openai') return 'GPT';
    if (provider === 'google') return 'Gemini';
    if (provider === 'deepseek') return 'DeepSeek';
    if (provider === 'moonshot') return 'Kimi';
    if (provider === 'ollama') return 'Ollama';
    if (provider === 'mlx') return 'MLX';
    const model = modelDisplayLabel(card?.memda_model_id || card?.model_id || card?.model || '');
    if (/claude|opus|sonnet|haiku/i.test(model)) return 'Claude';
    if (/gpt|o[1-9]|codex/i.test(model)) return 'GPT';
    if (/gemini/i.test(model)) return 'Gemini';
    if (/deepseek/i.test(model)) return 'DeepSeek';
    return 'Model';
  }

  function agentBadgeColorKey(agentType) {
    switch (agentType) {
      case 'claude':
      case 'claude-desktop': return 'anthropic';
      case 'codex': return 'openai';
      case 'gemini': return 'google';
      case 'memda': return 'memda';
      case 'cursor': return 'cursor';
      case 'opencode': return 'opencode';
      default: return '';
    }
  }

  // Identify the CODING AGENT (Memda, Claude Code, Codex, …) — not the model
  // provider underneath. Memda routes to Claude, so a provider chip mislabels
  // every Memda session "Anthropic"; show the agent name and keep the
  // model/provider in the tooltip. Mirrors recentSessionAgentBadgeHtml on desktop.
  function providerBadge(card) {
    const types = (window.SessionSearchUtils && typeof SessionSearchUtils.getRecentSessionAgentTypes === 'function')
      ? SessionSearchUtils.getRecentSessionAgentTypes(card)
      : [];
    const agentType = isMemdaOwnedSession(card) ? 'memda' : (types[0] || '');
    if (!agentType || agentType === 'shell') return '';
    const label = (window.SessionSearchUtils && typeof SessionSearchUtils.recentAgentFilterLabel === 'function')
      ? SessionSearchUtils.recentAgentFilterLabel(agentType)
      : agentType;
    const colorKey = agentBadgeColorKey(agentType) || 'unknown';
    const safeKey = colorKey.replace(/[^a-z0-9-]/g, '') || 'unknown';
    const providerK = sessionAiProviderKey(card);
    const providerText = (providerK && providerK !== colorKey) ? providerLabel(providerK) : '';
    const model = String(card.model_id || card.model || '').trim();
    const detail = [providerText, model].filter(Boolean).join(' · ');
    const title = detail ? `${label} · ${detail}` : `Agent: ${label}`;
    return `<span class="mobile-provider-badge mobile-provider-${esc(safeKey)}" title="${esc(title)}" aria-label="${esc(title)}">${esc(label)}</span>`;
  }

  function pluralize(count, singular) {
    return `${count} ${singular}${count === 1 ? '' : 's'}`;
  }

  function isMainBranch(branch, wt) {
    const value = String(branch || '').trim();
    return wt?.isMain === true || value === 'main' || value === 'master';
  }

  function sessionWorktreeDiff(card) {
    const wt = card?.worktreeStatus || card?.worktree || card?.meta?.worktreeStatus || null;
    if (!wt) return null;
    const branch = String(wt.branch || card?.branch || card?.gitBranch || (wt.isMain ? 'main' : '')).trim();
    if (!branch) return null;
    const isMain = isMainBranch(branch, wt);
    const dirtyFiles = window.CTMGitCountText.count(wt.dirtyFiles);
    const unmergedCommits = isMain
      ? window.CTMGitCountText.firstKnownCount(wt.unpushedCommits, wt.mainRemote?.ahead, wt.ahead, wt.unmergedCommits)
      : window.CTMGitCountText.firstKnownCount(wt.unmergedCommits, wt.ahead);
    if (!(dirtyFiles > 0) && !(unmergedCommits > 0)) return null;
    // Would merging this branch into main change main? false = commits exist but net change is
    // already integrated/superseded. Default true when absent (older payload).
    const netContentDiffers = isMain ? false : (wt.netContentDiffers !== false);
    const repoRoot = wt.repoRoot || null;
    const ownRepoRoot = wt.ownRepoRoot || null;
    return {
      branch,
      dirtyFiles,
      unmergedCommits,
      netContentDiffers,
      isMain,
      worktreeName: wt.worktreeName || '',
      worktreePath: wt.worktreePath || card?.project || card?.cwd || '',
      // What was counted, in which repo, at which head — the title names its operands.
      baseRef: wt.baseRef || null,
      repoRoot,
      foreignOf: ownRepoRoot && repoRoot && ownRepoRoot !== repoRoot ? ownRepoRoot : null,
      home: wt.home || null,
      headOid: wt.headOid || null,
      patchEquivalence: wt.patchEquivalence,
    };
  }

  function worktreeFinishTarget(card, diff = null) {
    const resolvedDiff = diff || sessionWorktreeDiff(card);
    if (!card?.id || !resolvedDiff) return null;
    return {
      sessionId: card.id,
      title: card.title || card.id || 'Session',
      agent: normalizeSkillAgent(card.agent || card.provider || ''),
      branch: resolvedDiff.branch,
      dirtyFiles: resolvedDiff.dirtyFiles,
      unmergedCommits: resolvedDiff.unmergedCommits,
      isMain: !!resolvedDiff.isMain,
      worktreeName: resolvedDiff.worktreeName || '',
      worktreePath: resolvedDiff.worktreePath || card.project || card.cwd || '',
      cwd: card.project || card.cwd || resolvedDiff.worktreePath || '',
      lastAgentOutputAt: card.lastAgentOutputAt || card.agentOutputAt || card.lastPtyActivity || card.lastActivity || '',
    };
  }

  function normalizeWorktreePathKey(value) {
    return String(value || '').trim().replace(/\/+$/, '');
  }

  function worktreeCandidateLabel(card) {
    return [
      card?.title || card?.id || 'Session',
      normalizeSkillAgent(card?.agent || card?.provider || '') || 'agent',
      compactPath(card?.project || card?.cwd || ''),
    ].filter(Boolean).join(' · ');
  }

  function scoreWorktreeSessionCandidate(card, target) {
    if (!card?.id || !target) return -1;
    const cardDiff = sessionWorktreeDiff(card);
    const targetPath = normalizeWorktreePathKey(target.worktreePath || target.cwd);
    const cardPath = normalizeWorktreePathKey(cardDiff?.worktreePath || card.project || card.cwd);
    const targetBranch = String(target.branch || '').trim();
    const cardBranch = String(cardDiff?.branch || card.branch || card.gitBranch || '').trim();
    let score = 0;
    if (targetPath && cardPath && targetPath === cardPath) score += 70;
    if (targetBranch && cardBranch && targetBranch === cardBranch) score += 45;
    if (target.worktreeName && cardDiff?.worktreeName && target.worktreeName === cardDiff.worktreeName) score += 18;
    const agent = normalizeSkillAgent(card.agent || card.provider || '');
    if (['codex', 'claude', 'opencode', 'gemini', 'memda'].includes(agent)) score += 8;
    const lane = `${cardBucket(card)} ${card.status || ''}`.toLowerCase();
    if (/running|needs_you|waiting/.test(lane)) score += 4;
    return score;
  }

  function worktreeSessionCandidateRank(card, target) {
    if (!card?.id || !target) return 0;
    const cardDiff = sessionWorktreeDiff(card);
    const targetPath = normalizeWorktreePathKey(target.worktreePath || target.cwd);
    const cardPath = normalizeWorktreePathKey(cardDiff?.worktreePath || card.project || card.cwd);
    const targetBranch = String(target.branch || '').trim();
    const cardBranch = String(cardDiff?.branch || card.branch || card.gitBranch || '').trim();
    const pathMatch = !!(targetPath && cardPath && targetPath === cardPath);
    const branchMatch = !!(targetBranch && cardBranch && targetBranch === cardBranch);
    const worktreeMatch = !!(target.worktreeName && cardDiff?.worktreeName && target.worktreeName === cardDiff.worktreeName);
    if (pathMatch && branchMatch) return 4;
    if (pathMatch) return 3;
    if (branchMatch && worktreeMatch) return 2;
    if (branchMatch || worktreeMatch) return 1;
    return 0;
  }

  function worktreeSessionCandidates(target) {
    if (!target) return [];
    const seen = new Set();
    const candidates = [];
    for (const card of state.sessions || []) {
      if (!card?.id || seen.has(card.id)) continue;
      seen.add(card.id);
      const matchRank = worktreeSessionCandidateRank(card, target);
      const score = scoreWorktreeSessionCandidate(card, target);
      if (matchRank <= 0 && card.id !== target.sessionId) continue;
      candidates.push({
        sessionId: card.id,
        title: card.title || card.id || 'Session',
        agent: normalizeSkillAgent(card.agent || card.provider || ''),
        cwd: card.project || card.cwd || '',
        lastAgentOutputAt: card.lastAgentOutputAt || card.agentOutputAt || card.lastPtyActivity || card.lastActivity || '',
        agentOutputMs: sessionAgentOutputMs(card),
        matchRank,
        score,
        label: worktreeCandidateLabel(card),
      });
    }
    if (!candidates.some((item) => item.sessionId === target.sessionId)) {
      candidates.push({
        sessionId: target.sessionId,
        title: target.title || target.sessionId || 'Session',
        agent: target.agent || '',
        cwd: target.cwd || target.worktreePath || '',
        lastAgentOutputAt: target.lastAgentOutputAt || '',
        agentOutputMs: observedTimeMs(target.lastAgentOutputAt),
        matchRank: 4,
        score: 100,
        label: [target.title || target.sessionId || 'Session', target.agent || 'agent', compactPath(target.cwd || target.worktreePath || '')].filter(Boolean).join(' · '),
      });
    }
    candidates.sort((a, b) => {
      if ((b.matchRank || 0) !== (a.matchRank || 0)) return (b.matchRank || 0) - (a.matchRank || 0);
      if ((b.agentOutputMs || 0) !== (a.agentOutputMs || 0)) return (b.agentOutputMs || 0) - (a.agentOutputMs || 0);
      if (b.score !== a.score) return b.score - a.score;
      return String(a.title).localeCompare(String(b.title));
    });
    return candidates.map((candidate, index) => ({ ...candidate, best: index === 0 }));
  }

  function applyWorktreeFinishSession(target, sessionId, candidates = []) {
    if (!target) return target;
    const card = findSession(sessionId);
    const candidate = candidates.find((item) => item.sessionId === sessionId);
    return {
      ...target,
      sessionId: sessionId || target.sessionId,
      title: card?.title || candidate?.title || target.title,
      agent: normalizeSkillAgent(card?.agent || card?.provider || candidate?.agent || target.agent || ''),
      cwd: card?.project || card?.cwd || candidate?.cwd || target.cwd,
      lastAgentOutputAt: card?.lastAgentOutputAt || card?.agentOutputAt || card?.lastPtyActivity || candidate?.lastAgentOutputAt || target.lastAgentOutputAt || '',
    };
  }

  function worktreeFinishDataset(target) {
    if (!target) return '';
    const fields = {
      worktreeFinish: target.branch,
      worktreeSession: target.sessionId,
      worktreeBranch: target.branch,
      worktreePath: target.worktreePath,
      worktreeCwd: target.cwd,
    };
    return Object.entries(fields)
      .map(([key, value]) => ` data-${key.replace(/[A-Z]/g, (ch) => `-${ch.toLowerCase()}`)}="${esc(value || '')}"`)
      .join('');
  }

  // The landing chip's text comes from public/js/landing-chip-text.js — the SAME module the desktop
  // page loads, so the phone parity rule is now structural, not two hand-kept
  // copies that could drift. These aliases keep every call site in this file unchanged.
  function landingQueueText(landing) { return window.CTMLandingChipText.queueText(landing); }
  function landingTitleText(landing) { return window.CTMLandingChipText.titleText(landing); }
  function landingOf(card) {
    return card && card.workspaceTracking ? card.workspaceTracking.landing : null;
  }
  // The conflict radar is not on the row, same as desktop: it lives in the details Radar row.
  function landingChipText(card) {
    return landingQueueText(landingOf(card));
  }

  function sessionDiffTags(card, opts = {}) {
    const diff = sessionWorktreeDiff(card);
    const landingText = landingChipText(card);
    if (!diff && !landingText) return '';
    const chips = [];
    const interactive = !!opts.interactive;
    // A landing-only chip has no worktree diff to finish, so every `diff.` read below is guarded.
    const actionTarget = interactive && diff ? worktreeFinishTarget(card, diff) : null;
    if (diff && diff.dirtyFiles > 0) {
      const label = pluralize(diff.dirtyFiles, 'file');
      const title = diff.isMain
        ? `${diff.branch}: ${pluralize(diff.dirtyFiles, 'uncommitted file')} on main`
        : `${diff.branch}: ${pluralize(diff.dirtyFiles, 'uncommitted file')}`;
      const actionTitle = interactive ? `${title}. Ask the owning session to finish it.` : title;
      chips.push(interactive
        ? `<button class="session-diff-chip session-diff-chip-action files" type="button"${worktreeFinishDataset(actionTarget)} title="${esc(actionTitle)}" aria-label="${esc(actionTitle)}">${esc(label)}</button>`
        : `<span class="session-diff-chip files" title="${esc(title)}" aria-label="${esc(title)}">${esc(label)}</span>`);
    }
    if (diff && diff.unmergedCommits > 0) {
      const label = pluralize(diff.unmergedCommits, 'commit');
      // netContentDiffers === false → commits exist but merging changes nothing (integrated/
      // superseded). Dim the chip + clarify the title so it's distinct from real unmerged work.
      const netNoop = !diff.isMain && diff.netContentDiffers === false;
      const baseTitle = window.CTMGitCountText.diffCountTitle(diff);
      const title = netNoop
        ? `${baseTitle} · merging changes nothing (integrated/superseded — safe to clean up)`
        : baseTitle;
      const actionTitle = interactive ? `${title}. Ask the owning session to finish it.` : title;
      const commitsCls = netNoop ? 'commits commits-noop' : 'commits';
      chips.push(interactive
        ? `<button class="session-diff-chip session-diff-chip-action ${commitsCls}" type="button"${worktreeFinishDataset(actionTarget)} title="${esc(actionTitle)}" aria-label="${esc(actionTitle)}">${esc(label)}</button>`
        : `<span class="session-diff-chip ${commitsCls}" title="${esc(title)}" aria-label="${esc(title)}">${esc(label)}</span>`);
    }
    if (landingText) {
      // Same text as the desktop landing chip; the tooltip carries the time the row no longer shows.
      const landingTitle = landingTitleText(landingOf(card));
      chips.push(`<span class="session-diff-chip landing" title="${esc(landingTitle)}" aria-label="${esc(landingTitle)}">${esc(landingText)}</span>`);
    }
    // A landing-only tag row is labelled with the TITLE text (it opens with "landing queue: …"), so
    // the time the row no longer shows is still announced, without saying "landing queue" twice.
    const label = diff
      ? (diff.isMain ? `Main branch changes for ${diff.branch}` : `Branch diff for ${diff.branch}`)
      : landingTitleText(landingOf(card));
    return `<span class="session-diff-tags" aria-label="${esc(label)}">${chips.join('')}</span>`;
  }

  function randomId() {
    if (window.crypto && typeof window.crypto.randomUUID === 'function') return window.crypto.randomUUID();
    return `mobile-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  }

  function setTab(tab) {
    const previousTab = state.activeTab;
    state.activeTab = tab;
    // Entering the More tab from any other tab lands on the root, never a stale
    // Review browse: clear the subview flag before this function's render/renderMore.
    if (tab === 'more' && previousTab !== 'more') state.moreSubview = '';
    document.documentElement.dataset.mobileTab = tab;
    document.body.dataset.mobileTab = tab;
    if (tab === 'status' && previousTab !== 'status') state.statusDefaultDetail.suppressedSessionId = '';
    document.querySelectorAll('.nav-item').forEach((btn) => {
      const active = btn.dataset.tab === tab;
      btn.classList.toggle('active', active);
      if (active) btn.setAttribute('aria-current', 'page');
      else btn.removeAttribute('aria-current');
    });
    document.querySelectorAll('.mobile-view').forEach((view) => {
      view.classList.toggle('active', view.id === `view-${tab}`);
    });
    $('app-title').textContent = tab === 'memda' ? 'Memda' : tab.charAt(0).toUpperCase() + tab.slice(1);
    if (tab === 'search') setTimeout(() => $('search-input')?.focus(), 50);
    render();
    if (tab === 'memda') {
      refreshMemdaHealth({ quiet: true }).then((payload) => {
        if (payload && state.activeTab === 'memda') renderMemda();
      }).catch(() => {});
    }
    if (tab === 'more') loadPushState().then(() => renderMore()).catch(() => renderMore());
  }

  function openPrimaryTab(tab, opts = {}) {
    const next = /^(status|agents|memda|search|more)$/.test(tab || '') ? tab : 'status';
    if (state.docViewer.open || isDetailOpen()) {
      closeDetailShell();
    } else {
      state.docViewer.open = false;
      state.docViewer.loading = false;
      state.docViewer.error = '';
      state.docViewer.document = null;
      state.docViewer.review = null;
    }
    setTab(next);
    if (opts.replaceHash !== false) replaceHash(`#${next}`);
  }

  function homeSectionId(key) {
    const suffix = String(key || '').trim().replace(/[^a-z0-9_-]+/gi, '-').replace(/^-+|-+$/g, '');
    return suffix ? `home-section-${suffix}` : '';
  }

  // One home section: a titled list of rows. Titles come from SessionHomeBuckets (the one owner of the bucket names).
  function section(key, rows, emptyText = '') {
    const title = SessionHomeBuckets.BUCKET_TITLES[key] || key;
    const body = rows.length
      ? rows.join('')
      : `<div class="empty-state">${esc(emptyText || 'Nothing here right now.')}</div>`;
    const id = homeSectionId(key);
    const sectionAttrs = id
      ? ` id="${esc(id)}" data-home-section="${esc(key)}" tabindex="-1" aria-label="${esc(`${title} sessions`)}"`
      : '';
    return `
      <section class="section-block"${sectionAttrs}>
        <div class="section-title"><span>${esc(title)}</span><span>${rows.cardCount != null ? rows.cardCount : rows.length}</span></div>
        <div class="section-rows">
          ${body}
        </div>
      </section>
    `;
  }

  // One worker tree, two screens: the SAME grouping rule and label text
  // as the desktop sidebar (public/js/core/worker-tree.js). A worker nests under its lead's row; a worker
  // with no rendered lead joins ONE "Workers without a lead" group -- never an ordinary session row.
  function homeWorkerPlan(cards, allCards) {
    const rows = (cards || []).map((card) => {
      const terminal = card.workerTerminal === true;
      return {
        id: card.id,
        card,
        agentRole: card.agentRole || card.agent_role || '',
        parentId: card.parentAgentSessionId || card.parent_agent_session_id || '',
        terminal,
        failed: terminal && !!(card.workerFailure || card.worker_failure), idle: !terminal && SessionHomeBuckets.bucketForRow(card, Date.now()).cls === 'idle', // Desktop parity (public/index.html:26783 uses getSessionStatus(s).cls) -- the SAME status selector the phone already uses for the row chip, so a CTM worker whose turn ended is "idle", never "working". Appended to an existing line: public/m/app.js is line-frozen (net 0).
      };
    });
    // Native subagent rows: appended for every card and
    // nested by the SAME rule. They are not sessions, so the visible set stays the CARD ids only.
    for (const card of cards || []) for (const r of nativeSubagentRows(card.id, card.nativeSubagents)) rows.push(r);
    const grouped = groupWorkerRowsWithContext(rows, new Set((cards || []).map((c) => c.id)), new Set((allCards || cards || []).map((c) => c.id))); // drawnIds = this list, allIds = the full box+search list, so a worker whose lead sits in another section lands in contextByLead instead of vanishing. Appended to an existing line: public/m/app.js is line-frozen (net 0).
    const workerIds = new Set();
    // workerIds filters session cards out of the top level; a native row id is not a session.
    grouped.nestedByParent.forEach((kids) => kids.forEach((kid) => { if (kid.agentRole !== 'native') workerIds.add(kid.id); }));
    grouped.leadless.forEach((kid) => { if (kid.agentRole !== 'native') workerIds.add(kid.id); });
    return { nestedByParent: grouped.nestedByParent, contextByLead: grouped.contextByLead, leadless: grouped.leadless, workerIds, programs: (typeof phoneProgramModel === 'function') ? phoneProgramModel(rows, { programOf: (row) => (row && row.card && (row.card.program || (row.card.meta && row.card.meta.program))) || null }).programs : [] }; // The SAME module export as the desktop screens (public/js/core/program-groups.js); contextByLead names every worker whose lead is in the full list but not this one
  }

  function homeWorkerGroupExpanded(key, kids) {
    return window.homeWorkerGroupExpanded(state.homeWorkerExpanded, key, kids);
  }

  function homeWorkerToggleHtml(key, kids, title) {
    return window.homeWorkerToggleHtml(key, kids, title, homeWorkerGroupExpanded(key, kids), {
      esc, workerGroupLabel, leadlessKey: WORKER_LEADLESS_KEY,
    });
  }

  function homeWorkerRowsHtml(key, kids, opts) {
    const toggle = homeWorkerToggleHtml(key, kids, opts && opts.title);
    if (!homeWorkerGroupExpanded(key, kids)) return toggle;
    return toggle + `<div class="home-worker-rows">${kids.map((kid) => (kid.agentRole === 'native' ? homeNativeRowHtml(kid) : sessionRow(kid.card, { searchTokens: opts && opts.searchTokens, worker: true }))).join('')}</div>`;
  }

  // One native subagent row on the phone. It is a child transcript action, never a session row.
  function homeNativeRowHtml(kid) {
    return window.homeNativeSubagentRowHtml(kid, { esc, modelDisplayLabel });
  }

  // A lead's row followed by its workers' toggle (and rows while expanded); a plain card is just its row.
  // A context-lead UNIT draws the lead's row dimmed through data-lead-context, its workers indented beneath it.
  function homeCardUnitHtml(card, view) {
    const html = card && card.contextLead ? `<div class="home-lead-context" data-lead-context="1">${sessionRow(card.contextLead, { searchTokens: view.tokens })}<div class="home-worker-rows">${(card.contextRows || []).map((row) => sessionRow(row.card, { searchTokens: view.tokens, worker: true })).join('')}</div></div>` : sessionRow(card, { searchTokens: view.tokens });
    const kids = view.workerPlan && view.workerPlan.nestedByParent.get(card.id);
    return kids ? html + homeWorkerRowsHtml(card.id, kids, { searchTokens: view.tokens }) : html;
  }

  // The section's top-level units -- cards, plus one context-lead unit per worker whose lead is in the full list but not this section (see homeContextUnits).
  function homeLeadCards(view, key) {
    return window.homeContextUnits(view.byBucket[key].filter((card) => !view.pinnedRootIds?.has(card.id)), view.fullSessions || view.sessions, { dropLeadless: true });
  }

  function leadlessWorkersSection(view) {
    return window.homeLeadlessWorkersHtml(view, homeWorkerRowsHtml, WORKER_LEADLESS_KEY, WORKER_LEADLESS_TITLE);
  }

  async function retireWorkers(body) {
    const calls = [api('/api/sessions/workers/retire', { method: 'POST', body })];
    if (body && body.lead) calls.push(api('/api/sessions/' + encodeURIComponent(body.lead) + '/native-subagents/clear', { method: 'POST' }));
    try {
      await Promise.all(calls);
    } catch (err) {
      // The hub's refusal body carries a plain-words `message`; api() exposes it as err.message
      // (responseErrorMessage reads the body's `message` first). Never a bare status code.
      toast(err?.message || 'Could not clear workers. Nothing was cleared — try again.');
      return;
    }
    scheduleRefresh(0);
  }

  function toggleHomeWorkerGroup(key, wasExpanded) {
    state.homeWorkerExpanded = { ...(state.homeWorkerExpanded || {}), [key]: !wasExpanded };
    if (state.activeTab === 'agents') renderAgents(); else renderStatus();
    requestAnimationFrame(() => {
      const head = Array.from(document.querySelectorAll('[data-home-worker-toggle]')).find((node) => node.dataset.homeWorkerToggle === key);
      if (head) head.focus({ preventScroll: true });
    });
  }

  // Inactive: ONE tappable header row; its rows are not built until it is open (collapsed on every load,
  // in-memory state only). While the home filter has text it counts as open and shows the matches.
  function inactiveSection(cards, view) {
    const open = !!view.searchActive || !!state.homeInactiveOpen;
    const id = homeSectionId('inactive');
    const rows = (typeof phoneProgramRowsHtml === 'function') ? phoneProgramRowsHtml(cards, { itemHtml: (card) => homeCardUnitHtml(card, view), escHtml: esc, programOf: () => null, groupExpandedMap: view.phoneGroupOpen, allCards: view.sessions, bucket: 'inactive' }) : cards.map((card) => homeCardUnitHtml(card, view)); // The rows are built REGARDLESS of open, so the collapsed label and the "render nothing" decision equal what the OPEN section would draw (an all-inactive user group still gets its head/pin/rollup here; programOf:()=>null keeps this section's rows exactly as they were rendered before). Line-neutral: public/m/app.js sits exactly at its file-size freeze
    /* Every inactive card rides inside a group another section draws -- nothing to show, so no header either, open or closed. */ const count = rows.cardCount != null ? rows.cardCount : cards.length; return count ? `
      <section class="section-block home-inactive" id="${esc(id)}" data-home-section="inactive" tabindex="-1" aria-label="Inactive sessions">
        <button class="home-inactive-head" type="button" data-home-inactive-toggle aria-expanded="${open ? 'true' : 'false'}" aria-controls="home-inactive-rows">
          <span>Inactive · ${count}</span>
          <span class="home-inactive-chevron" aria-hidden="true">${open ? '▾' : '▸'}</span>
        </button>
        ${open ? `<div class="section-rows" id="home-inactive-rows">${rows.join('')}</div>` : ''}
      </section>
    ` : '';
  }

  function toggleHomeInactive() {
    state.homeInactiveOpen = !state.homeInactiveOpen;
    renderStatus();
    requestAnimationFrame(() => {
      const head = document.querySelector('[data-home-inactive-toggle]');
      if (head) head.focus({ preventScroll: true });
    });
  }

  function normalizeHomeSearchText(value) {
    if (window.SessionSearchUtils && typeof window.SessionSearchUtils.normalizeSearchValue === 'function') {
      return window.SessionSearchUtils.normalizeSearchValue(value);
    }
    return String(value || '').toLowerCase().replace(/\s+/g, ' ').trim();
  }

  function homeSearchTokens(query) {
    return normalizeHomeSearchText(query)
      .split(' ')
      .map((token) => token.trim())
      .filter(Boolean)
      .slice(0, 12);
  }

  function homeSessionSearchText(card) {
    if (!card) return '';
    const snippets = Array.isArray(card.searchSnippets)
      ? card.searchSnippets.map((item) => item && item.text).filter(Boolean)
      : [];
    const worktree = card.worktreeStatus || {};
    return normalizeHomeSearchText([
      card.searchText,
      card.title,
      card.agent,
      card.provider,
      card.model,
      card.model_id,
      card.modelProvider,
      card.model_provider,
      card.branch,
      card.cwd,
      card.project,
      card.projectPath,
      card.bucket,
      card.status,
      card.actionKind,
      card.actionLabel,
      card.goal,
      card.intent,
      card.progressSummary,
      card.progress,
      card.recommendation,
      (card.dismissedToIdle || card.dismissedToReady) ? 'dismissed ready' : '',
      worktree.branch,
      worktree.worktreeName,
      worktree.worktreePath,
      worktree.state,
      worktree.summary,
      worktree.isMain ? 'main branch local work' : '',
      worktree.dirtyFiles ? `${worktree.dirtyFiles} changed files` : '',
      worktree.unpushedCommits ? `${worktree.unpushedCommits} local commits` : '',
      worktree.unmergedCommits ? `${worktree.unmergedCommits} unmerged commits` : '',
      ...(card.evidence || []),
      ...snippets,
    ].filter(Boolean).join(' '));
  }

  function homeSessionMatchesSearch(card, tokens) {
    if (!tokens || !tokens.length) return true;
    const text = homeSessionSearchText(card);
    return tokens.every((token) => text.includes(token));
  }

  function buildHomeFilteredView() {
    const query = String(state.homeSearchQuery || '').trim();
    const tokens = homeSearchTokens(query);
    const searchActive = tokens.length > 0;
    const original = globalThis.CTMBoxFilter ? globalThis.CTMBoxFilter.filterCards(visibleStatusSessions(state.sessions), undefined, globalThis.CTMBoxFilter.mergeMachines(state.standupMachines, state.machines)) : visibleStatusSessions(state.sessions); // The remembered box narrows the list (and its counts) before the search tokens and the buckets; public/m/box-filter.js owns the rule and the fall-back to All; the enabled boxes ride along (3rd arg) so an ENABLED box with no sessions here still gets a chip -- still line-neutral; the snapshot's machines are merged with the sheet's /api/machines rows (same id => the sheet's richer row wins)
    const searched = searchActive
      ? original.filter((card) => homeSessionMatchesSearch(card, tokens))
      : original;
    // Counts are computed BEFORE the count
    // filter (so every button keeps its total while one is selected), then the filter narrows the list
    // through the SAME bucketForRow the counts use, with ONE `now` for both.
    const now = Date.now();
    const counts = SessionHomeBuckets.countBuckets(searched, now);
    const countFilter = String(state.homeCountFilter || '');
    const sessions = countFilter ? searched.filter((card) => SessionHomeBuckets.bucketForRow(card, now).bucket === countFilter) : searched;
    const byBucket = { running: [], needs_you: [], recent: [], inactive: [] };
    if (typeof stampProgramRowDisplay === 'function') stampProgramRowDisplay(original, { bucketOf: cardBucket, ownOf: verdictPillForCard }); // Stamp the WHOLE list, so an EM card joins its lanes' section
    for (const card of sessions) byBucket[(typeof programDisplayBucket === 'function' ? programDisplayBucket(card, cardBucket(card)) : cardBucket(card))].push(card); // cardBucket stays the fallback; the DERIVED bucket places the EM card only
    for (const key of SessionHomeBuckets.BUCKETS) {
      byBucket[key].sort((a, b) => SessionHomeBuckets.compareWithinBucket(key, a, b));
    }
    return {
      query,
      tokens,
      searchActive,
      sessions,
      fullSessions: searched, byBucket, // The full box+search-filtered list BEFORE the count filter narrows it, so a section (and the flat count section) can still find a worker's lead whose own bucket is not the one being drawn. Appended in place: public/m/app.js is line-frozen (net 0)
      counts,
      countFilter,
      matchCount: sessions.length,
      totalCount: original.length,
    };
  }

  function syncHomeSearchControls(view) {
    const wrap = $('home-search');
    const input = $('home-search-input');
    const status = $('home-search-status');
    if (wrap) wrap.classList.toggle('has-query', !!view.searchActive);
    if (input && input.value !== state.homeSearchQuery) input.value = state.homeSearchQuery || '';
    if (status) {
      const boxes = globalThis.CTMBoxFilter ? globalThis.CTMBoxFilter.mergeMachines(state.standupMachines, state.machines) : [];
      const uncovered = globalThis.CTMBoxFilter ? globalThis.CTMBoxFilter.uncoveredBoxes(visibleStatusSessions(state.sessions), boxes) : [];
      status.textContent = (view.searchActive ? `${view.matchCount}/${view.totalCount} matches` : `${view.counts.running + view.counts.needs_you + view.counts.recent} active · ${view.counts.inactive} older`) + (globalThis.CTMBoxFilter ? globalThis.CTMBoxFilter.coverageNote(uncovered, { query: view.searchActive }) : ''); // The status line names the enabled boxes it could not cover (an unreachable box owning no card in this list); the no-query line counts the SAME buckets the tiles draw ("51 active · 96 older" — running+needs_you+recent, then the inactive tail) so the three numbers can never disagree; the search branch keeps its match/total form
    }
    // A Home query with fewer than 3 cards hands off to the Search tab (which also covers ended sessions and every computer). A JS-owned sibling host, so #home-search-status's own text is left untouched.
    const allHost = status && status.parentNode;
    if (allHost && !allHost.__ctmSearchAllBound) { allHost.__ctmSearchAllBound = true; allHost.addEventListener('click', (event) => { if (!event.target?.closest?.('[data-search-all]')) return; event.preventDefault(); openPrimaryTab('search'); applySearchSuggestion(state.homeSearchQuery); }); }
    if (allHost) { const old = $('home-search-all'); if (old) old.remove(); if (view.searchActive && view.matchCount < 3) allHost.insertAdjacentHTML('beforeend', '<div id="home-search-all" class="home-search-all"><button class="secondary-link" type="button" data-search-all>Search all sessions, including ended →</button></div>'); }
  }

  function homeSearchMatchesText(value, tokens) {
    if (!tokens || !tokens.length) return true;
    const text = normalizeHomeSearchText(value);
    return tokens.every((token) => text.includes(token));
  }

  function homeBestSearchSnippet(card, tokens) {
    if (!tokens || !tokens.length || !Array.isArray(card && card.searchSnippets)) return null;
    const hiddenFields = new Set(['user', 'assistant']);
    return card.searchSnippets.find((item) => (
      item && hiddenFields.has(String(item.field || '').toLowerCase()) && homeSearchMatchesText(item.text, tokens)
    )) || card.searchSnippets.find((item) => (
      item && hiddenFields.has(String(item.field || '').toLowerCase()) && tokens.some((token) => normalizeHomeSearchText(item.text).includes(token))
    )) || null;
  }

  function renderHomeSearchMatch(card, tokens) {
    const snippet = homeBestSearchSnippet(card, tokens);
    if (!snippet) return '';
    const field = String(snippet.field || 'Match');
    const text = String(snippet.text || '').trim();
    if (!text) return '';
    return `
      <span class="home-search-match">
        <span class="home-search-match-label">${esc(field)}</span>${esc(text)}
      </span>
    `;
  }

  const RAIL_FOR_BUCKET = { running: 'running', needs_you: 'needs_user', recent: 'continue_later', inactive: 'exited' };

  function projectLeaf(card) {
    return globalThis.CtmFsPath?.baseName(String(card?.project || card?.cwd || ''), globalThis.CtmFsPath?.flavorForPath(card?.project || card?.cwd)) || '';
  }

  // The count text a home row and the session page share: files and commits, each only when > 0.
  function sessionDiffCountText(diff) {
    if (!diff) return '';
    return [
      diff.dirtyFiles > 0 ? pluralize(diff.dirtyFiles, 'file') : '',
      diff.unmergedCommits > 0 ? pluralize(diff.unmergedCommits, 'commit') : '',
    ].filter(Boolean).join(' · ');
  }

  // The ONE diff mark a home row carries: file and commit counts, no interaction.
  function sessionDiffMark(card) {
    const diff = sessionWorktreeDiff(card);
    if (!diff) return '';
    const titles = [];
    if (diff.dirtyFiles > 0) titles.push(`${diff.branch}: ${pluralize(diff.dirtyFiles, 'uncommitted file')}${diff.isMain ? ' on main' : ''}`);
    if (diff.unmergedCommits > 0) titles.push(window.CTMGitCountText.diffCountTitle(diff));
    const cls = [diff.dirtyFiles > 0 ? 'files' : '', diff.unmergedCommits > 0 ? 'commits' : ''].filter(Boolean).join(' ');
    return `<span class="row-diff-mark ${cls}" title="${esc(titles.join('; '))}">${esc(sessionDiffCountText(diff))}</span>`;
  }

  // Phone parity: the landing queue also rides the SESSION ROW mark, not just the worktree
  // sheet chip, matching the desktop landing chip on the session list row. Text is byte-identical to
  // `landingChipText` (and therefore to the desktop `landingQueueText`); the title carries the time.
  function sessionLandingMark(card) {
    const landingText = landingChipText(card);
    if (!landingText) return '';
    return `<span class="row-diff-mark landing" title="${esc(landingTitleText(landingOf(card)))}">${esc(landingText)}</span>`;
  }

  const sessionPins = window.CTMMobileSessionPins.createSessionPins({
    getState: () => state, captureLease: () => mobilePrivateLease, isCurrent: privateLeaseCurrent, api, responseErrorCode, canPin: () => !!state.auth?.scopes?.includes('admin'), runAuthorizedAction: (...args) => privateQueueActions.runMutation(...args),
    render, refresh, reportError: (message) => toast(message),
    captureFocus: () => {
      const active = document.activeElement;
      const root = active?.closest?.('#status-content, #agents-content');
      return active?.matches?.('[data-phone-session-pin]') && root
        ? { id: active.dataset.phoneSessionPin, tab: state.activeTab, rootId: root.id }
        : null;
    },
    restoreFocus: (token) => {
      if (!token?.id || token.tab !== state.activeTab || !token.rootId || (document.activeElement && document.activeElement !== document.body && !document.activeElement.matches?.('[data-phone-session-pin]'))) return;
      document.getElementById(token.rootId)?.querySelector(`[data-phone-session-pin="${CSS.escape(token.id)}"]`)?.focus({ preventScroll: true });
    },
  });
  const sessionRow = window.CTMMobileSessionRow.createSessionRow({
    state, cardBucket, cardDisplayBucket: (card) => (typeof programDisplayBucket === 'function' ? programDisplayBucket(card, cardBucket(card)) : cardBucket(card)), verdictChipForCard, projectLeaf, relativeAgeText, esc, RAIL_FOR_BUCKET, cardModelChip, phoneMachineChip,
    sessionDiffMark, sessionLandingMark, renderHomeSearchMatch,
    wakeScopeHint: () => (phonePolicy.phoneCan(state.auth, 'activate') ? '' : phonePolicy.phoneScopeHint('respond', state.auth?.tokenLabel || '')), // '' offers the Wake button, else its text is the remedy and it renders disabled.
    pinButton: (card) => `<button class="phone-session-pin ${sessionPins.isPinned(card) ? 'is-pinned' : ''}" type="button" data-phone-session-pin="${esc(card.id)}" aria-label="Pin session" aria-pressed="${sessionPins.isPinned(card) ? 'true' : 'false'}" title="${!sessionPins.canPin() ? 'Admin access is required to pin sessions' : (sessionPins.isPinned(card) ? 'Unpin session' : 'Pin session')}" ${!sessionPins.canPin() ? 'disabled' : (sessionPins.isPending(card.id) ? 'disabled aria-busy="true"' : '')}>📌</button>`,
  });

  function worktreeSummaryItems(sessions) {
    const byKey = new Map();
    for (const card of sessions || []) {
      const diff = sessionWorktreeDiff(card);
      if (!diff || !card?.id) continue;
      const key = `${diff.branch}\n${diff.worktreePath || card.project || card.cwd || card.id}`;
      const changedCount = diff.dirtyFiles + diff.unmergedCommits;
      const lastAgentOutput = sessionAgentOutputMs(card);
      const lastActivity = observedTimeMs(card.lastActivity || card.updatedAt || card.modifiedAt || '');
      const item = { card, diff, changedCount, lastAgentOutput, lastActivity };
      const existing = byKey.get(key);
      if (!existing
        || item.lastAgentOutput > existing.lastAgentOutput
        || (item.lastAgentOutput === existing.lastAgentOutput && item.lastActivity > existing.lastActivity)
        || (item.lastAgentOutput === existing.lastAgentOutput && item.lastActivity === existing.lastActivity && item.changedCount > existing.changedCount)) {
        byKey.set(key, item);
      }
    }
    const items = Array.from(byKey.values());
    return items.sort((a, b) => {
      if (b.lastAgentOutput !== a.lastAgentOutput) return b.lastAgentOutput - a.lastAgentOutput;
      if (b.lastActivity !== a.lastActivity) return b.lastActivity - a.lastActivity;
      if (b.changedCount !== a.changedCount) return b.changedCount - a.changedCount;
      if (a.diff.isMain !== b.diff.isMain) return a.diff.isMain ? -1 : 1;
      return String(a.card?.title || a.card?.id || '').localeCompare(String(b.card?.title || b.card?.id || ''));
    });
  }

  // The list of changed branches, rendered inside the existing review bottom sheet (opened from the home row).
  function renderWorktreeSummary(view) {
    const items = worktreeSummaryItems(view.sessions);
    return items.map(({ card, diff }) => {
      const title = diff.isMain ? 'Main branch' : diff.branch;
      const metaParts = [
        diff.isMain ? 'primary checkout' : (diff.worktreeName || 'worktree'),
        compactPath(diff.worktreePath || card.project || card.cwd || ''),
      ].filter(Boolean);
      return `
        <div class="worktree-summary-row ${diff.isMain ? 'main' : ''}" data-worktree-branch="${esc(diff.branch)}">
          <button class="worktree-summary-open" type="button" data-open-worktree-session="${esc(card.id)}" aria-label="${esc(`Open ${title} changes`)}">
            <span class="worktree-summary-copy">
              <span class="worktree-summary-title">${esc(title)}</span>
              <span class="worktree-summary-meta">${esc(metaParts.join(' · '))}</span>
            </span>
          </button>
          ${sessionDiffTags(card, { interactive: true })}
        </div>
      `;
    }).join('');
  }

  function worktreeBranchesRow(view) {
    const count = worktreeSummaryItems(view.sessions).length;
    if (!count) return '';
    return `
      <button class="home-branches-row" type="button" data-open-worktree-sheet aria-haspopup="dialog">
        <span>Branches with changes · ${count}</span>
        <span class="home-inactive-chevron" aria-hidden="true">›</span>
      </button>
    `;
  }

  function openWorktreeSheet() { openReviewSheet('worktrees'); }

  function worktreeFinishCountsText(target) {
    return [
      target?.dirtyFiles ? pluralize(target.dirtyFiles, 'file') : '',
      target?.unmergedCommits ? pluralize(target.unmergedCommits, 'commit') : '',
    ].filter(Boolean).join(' · ') || 'No pending diff';
  }

  function worktreeFinishSkillLabel() {
    if (state.worktreeFinish.skillLoading) {
      return state.worktreeFinish.action === 'pr' ? 'Finding PR skill...' : 'Finding review skill...';
    }
    const skill = state.worktreeFinish.skill;
    if (skill?.name) return `${skill.prefix || skill.invocation || '$'}${skill.name}`;
    if (state.worktreeFinish.skillResolved) return 'No matching skill found';
    return 'Will resolve before sending';
  }

  const privateWorktreeActions = window.CTMMobilePrivateWorktreeActions.createPrivateWorktreeActions({
    state,
    captureLease: () => mobilePrivateLease,
    isCurrent: privateLeaseCurrent,
    api,
    mobileSkillIntentPath,
    sanitizeSkillName,
    getSheet: () => $('worktree-finish-sheet'),
    renderWorktreeFinishSheet,
    worktreeFinishPlan,
    worktreeFinishCommand,
    sendRemoteMessage,
    remoteSendErrorMessage,
    refresh,
    closeWorktreeFinishSheet,
    toast,
    privateScopeChangedError,
  });

  function resolveWorktreeReviewSkill(target, action = 'finish', context = null) {
    return privateWorktreeActions.resolveWorktreeReviewSkill(target, action, context);
  }

  function worktreeFinishCommand(target, skill, action = 'finish') {
    const counts = worktreeFinishCountsText(target);
    const isPr = action === 'pr';
    const context = [
      '',
      `CTM mobile ${isPr ? 'PR' : 'finish'} request:`,
      `- Send to session: ${target.title} (${target.sessionId})`,
      `- Requested action: ${isPr ? 'create_pr' : 'finish_and_merge'}`,
      `- Branch: ${target.branch}`,
      `- Worktree: ${target.worktreePath || target.cwd || 'current session cwd'}`,
      `- Pending local work: ${counts}`,
      '',
      isPr
        ? 'Please validate the local git state, commit any intended local changes, push the branch if needed, create a PR to main, and report the PR URL. Do not merge directly.'
        : 'Please validate the local git state before reporting success. If main has unrelated local changes, the branch is not ready, or a merge conflict requires judgment, stop and explain the blocker.',
    ].join('\n');
    if (isPr) {
      if (skill?.name) return `${skill.prefix || skill.invocation || '$'}${skill.name} create a PR for this branch${context}`;
      return `Please review the local changes, commit anything needed, push the branch if required, and create a pull request to main.${context}`;
    }
    if (skill?.name) {
      const prefix = skill.prefix || skill.invocation || '$';
      const instruction = target.isMain
        ? `${prefix}${skill.name} commit the local main changes`
        : `${prefix}${skill.name} and merge to main`;
      return `${instruction}${context}`;
    }
    const instruction = target.isMain
      ? 'Please review and commit the local changes on main.'
      : 'Please review the local changes, commit them, and merge this branch to main.';
    return `${instruction}${context}`;
  }

  function worktreeFinishPlan(target, action = 'finish') {
    if (!target) {
      return {
        label: 'Continue',
        disabled: true,
        copy: 'Select changed local work before continuing.',
        steps: [],
      };
    }
    const isPr = action === 'pr';
    const disabled = isPr ? target.isMain : (target.isMain && target.dirtyFiles <= 0);
    const steps = isPr
      ? [
        'Choose the coding session that owns the terminal context for this worktree.',
        'Send a PR command to that selected session instead of changing git state from CTM.',
        'The agent reviews, commits if needed, pushes the branch if required, creates the PR, and returns the PR URL.',
      ]
      : [
        'Choose the coding session that owns the terminal context for this worktree.',
        'Resolve this user and agent\'s best finish skill from CTM\'s cached skill intent index.',
        'Send a finish command to that selected session instead of changing git state from CTM.',
        target.isMain
          ? 'The agent reviews and commits the main checkout changes in its own terminal context.'
          : 'The agent reviews, commits, validates, and merges the branch to main in its own terminal context.',
      ];
    if (disabled) {
      steps.push(isPr
        ? 'PR creation is only available for non-main worktree branches.'
        : 'No commit request is needed because this snapshot only reports commits already on main.');
    }
    const copy = disabled
      ? (isPr
        ? 'This is the primary checkout. Create a PR from a feature worktree branch instead.'
        : 'These commits are already on main. CTM will not push or mutate git state from the phone.')
      : (isPr
        ? 'CTM will ask the selected owning coding session to create a PR. The phone sends a prompt only; the agent performs git and GitHub operations in its own context.'
        : 'CTM will ask the selected owning coding session to finish this local work. The agent will run the resolved review workflow and perform the git operations in its own context.');
    const label = disabled
      ? (isPr ? 'PR needs branch' : 'Already on main')
      : state.worktreeFinish.busy
        ? 'Sending...'
        : (isPr ? 'Ask session to create PR' : 'Ask session to finish');
    return { label, disabled, copy, steps };
  }

  function renderWorktreeFinishSheet() {
    const sheet = $('worktree-finish-sheet');
    if (!sheet) return;
    const target = state.worktreeFinish.target;
    const action = state.worktreeFinish.action || 'finish';
    const plan = worktreeFinishPlan(target, action);
    const branch = target?.branch || 'local work';
    $('worktree-finish-title').textContent = action === 'pr'
      ? 'Create pull request'
      : (target?.isMain ? 'Finish main changes' : 'Finish worktree');
    $('worktree-finish-copy').textContent = plan.copy;
    $('worktree-finish-branch').textContent = branch;
    $('worktree-finish-path').textContent = compactPath(target?.worktreePath || target?.cwd || '');
    $('worktree-finish-session').textContent = target?.title || '';
    $('worktree-finish-counts').textContent = worktreeFinishCountsText(target);
    const skill = $('worktree-finish-skill');
    if (skill) skill.textContent = worktreeFinishSkillLabel();
    $('worktree-finish-plan').innerHTML = plan.steps
      .map((step) => `<li>${esc(step)}</li>`)
      .join('');
    document.querySelectorAll('[data-worktree-finish-action]').forEach((btn) => {
      const active = btn.dataset.worktreeFinishAction === action;
      btn.setAttribute('aria-checked', active ? 'true' : 'false');
      btn.disabled = !!state.worktreeFinish.busy;
    });
    const select = $('worktree-finish-session-select');
    if (select) {
      const candidates = state.worktreeFinish.candidates || [];
      select.innerHTML = candidates.map((candidate) => {
        const selected = candidate.sessionId === target?.sessionId ? ' selected' : '';
        const best = candidate.best ? 'Best match: ' : '';
        return `<option value="${esc(candidate.sessionId)}"${selected}>${esc(best + candidate.label)}</option>`;
      }).join('');
      select.disabled = !!state.worktreeFinish.busy || candidates.length <= 1;
    }
    const error = $('worktree-finish-error');
    if (error) {
      error.textContent = state.worktreeFinish.error || '';
      error.hidden = !state.worktreeFinish.error;
    }
    const confirm = $('worktree-finish-confirm');
    if (confirm) {
      confirm.textContent = plan.label;
      confirm.disabled = !!(state.worktreeFinish.busy || plan.disabled);
    }
    const cancel = $('worktree-finish-cancel');
    if (cancel) cancel.disabled = !!state.worktreeFinish.busy;
  }

  function refreshWorktreeFinishSkill(target, requestSeq, action = state.worktreeFinish.action || 'finish') {
    return privateWorktreeActions.refreshWorktreeFinishSkill(target, requestSeq, action);
  }

  function openWorktreeFinishSheetFromElement(el) {
    const sessionId = el?.dataset?.worktreeSession || '';
    const card = findSession(sessionId);
    const initialTarget = worktreeFinishTarget(card);
    if (!initialTarget) {
      toast('This worktree is no longer in the current status snapshot.');
      return;
    }
    const candidates = worktreeSessionCandidates(initialTarget);
    const target = candidates[0]?.sessionId
      ? applyWorktreeFinishSession(initialTarget, candidates[0].sessionId, candidates)
      : initialTarget;
    const requestSeq = state.worktreeFinish.requestSeq + 1;
    state.worktreeFinish = {
      open: true,
      busy: false,
      error: '',
      target,
      candidates,
      action: 'finish',
      skill: null,
      skillLoading: false,
      skillResolved: false,
      requestSeq,
    };
    const sheet = $('worktree-finish-sheet');
    if (sheet) sheet.hidden = false;
    renderWorktreeFinishSheet();
    refreshWorktreeFinishSkill(target, requestSeq, 'finish');
    const lease = mobilePrivateLease;
    const request = state.worktreeFinish;
    const sheetElement = sheet;
    const confirm = $('worktree-finish-confirm');
    const cancel = $('worktree-finish-cancel');
    setTimeout(() => {
      if (!privateLeaseCurrent(lease) || state.worktreeFinish !== request || request.requestSeq !== requestSeq
        || $('worktree-finish-sheet') !== sheetElement || sheetElement?.hidden) return;
      (confirm && !confirm.disabled ? confirm : cancel)?.focus?.();
    }, 0);
  }

  function closeWorktreeFinishSheet() {
    if (state.worktreeFinish.busy) return;
    state.worktreeFinish = {
      open: false,
      busy: false,
      error: '',
      target: null,
      candidates: [],
      action: 'finish',
      skill: null,
      skillLoading: false,
      skillResolved: false,
      requestSeq: state.worktreeFinish.requestSeq + 1,
    };
    const sheet = $('worktree-finish-sheet');
    if (sheet) sheet.hidden = true;
  }

  function ensureWorktreeFinishSkill(target, context = null) {
    return privateWorktreeActions.ensureWorktreeFinishSkill(target, context);
  }

  function setWorktreeFinishAction(action) {
    action = action === 'pr' ? 'pr' : 'finish';
    if (!state.worktreeFinish.open || state.worktreeFinish.busy || state.worktreeFinish.action === action) return;
    const requestSeq = state.worktreeFinish.requestSeq + 1;
    state.worktreeFinish.action = action;
    state.worktreeFinish.skill = null;
    state.worktreeFinish.skillLoading = false;
    state.worktreeFinish.skillResolved = false;
    state.worktreeFinish.error = '';
    state.worktreeFinish.requestSeq = requestSeq;
    renderWorktreeFinishSheet();
    refreshWorktreeFinishSkill(state.worktreeFinish.target, requestSeq, action);
  }

  function setWorktreeFinishSession(sessionId) {
    if (!state.worktreeFinish.open || state.worktreeFinish.busy || !sessionId) return;
    if (state.worktreeFinish.target?.sessionId === sessionId) return;
    const candidates = state.worktreeFinish.candidates || [];
    const target = applyWorktreeFinishSession(state.worktreeFinish.target, sessionId, candidates);
    const requestSeq = state.worktreeFinish.requestSeq + 1;
    state.worktreeFinish.target = target;
    state.worktreeFinish.skill = null;
    state.worktreeFinish.skillLoading = false;
    state.worktreeFinish.skillResolved = false;
    state.worktreeFinish.error = '';
    state.worktreeFinish.requestSeq = requestSeq;
    renderWorktreeFinishSheet();
    refreshWorktreeFinishSkill(target, requestSeq, state.worktreeFinish.action || 'finish');
  }

  function confirmWorktreeFinish() { return privateWorktreeActions.confirmWorktreeFinish(); }

  function renderLoadingRows(label) {
    return `<div class="empty-state">${esc(label)}</div>`;
  }

  // First-load placeholder: five rows the height of a session row, hidden from assistive tech.
  function renderSkeletonRows() {
    return Array.from({ length: 5 }, () => '<div class="skeleton-row" aria-hidden="true"><span class="skeleton-bar wide"></span><span class="skeleton-bar narrow"></span></div>').join('');
  }

  function renderMobileAuthRecoveryCard() {
    if (!state.cacheBlockedByAuth) return '';
    // × hidden until the card's copy changes (keyed by text).
    const dismissKey = 'Sign in to refresh this phone. The sessions below are a cached preview from this browser, not current CTM status.';
    if (window.CtmNoticeDismiss?.isDismissed?.('auth-recovery', dismissKey)) return '';
    const cachedCount = state.sessions.length;
    const dismiss = window.CTMSessionChrome?.noticeDismissHtml?.({ id: 'auth-recovery', key: dismissKey, label: 'Sign in to refresh this phone', esc }) || '';
    return `
      <section class="mobile-auth-recovery-card error-state">
        ${dismiss}
        <strong>Sign in to refresh this phone.</strong>
        <span>The sessions below are a cached preview from this browser, not current CTM status.</span>
        <span>${esc(cachedCount ? pluralize(cachedCount, 'cached session') : 'No cached sessions')} will refresh after pairing this origin.</span>
        <button class="primary-action compact" type="button" data-mobile-auth-action="sign-in">Pair this phone</button>
      </section>
    `;
  }

  function clientPhoneQueueSection() {
    const outboxCount = state.remoteOutbox.length;
    const pendingSubmissions = Array.from(state.remoteSubmissions.values())
      .filter((submission) => REMOTE_SUBMISSION_PENDING_STATUSES.has(submission.status)).length;
    const attentionSubmissions = Array.from(state.remoteSubmissions.values())
      .filter((submission) => REMOTE_SUBMISSION_ATTENTION_STATUSES.has(submission.status)).length;
    const status = attentionSubmissions ? window.CTMSendOutcome.SERVER_ATTENTION_STATUS : (outboxCount || pendingSubmissions) ? 'pending' : 'clear';
    return {
      id: 'phone_queue',
      level: attentionSubmissions ? 'warning' : 'ok',
      status,
      title: status === 'clear' ? 'Phone queue clear' : 'Phone queue active',
      message: status === 'clear'
        ? 'No queued or observing phone sends.'
        : [
            outboxCount ? `${outboxCount} queued` : '',
            pendingSubmissions ? `${pendingSubmissions} observing` : '',
            attentionSubmissions ? `${attentionSubmissions} need attention` : '',
          ].filter(Boolean).join(' · '),
      meta: {
        outbox_count: outboxCount,
        pending_submission_count: pendingSubmissions,
        attention_submission_count: attentionSubmissions,
      },
    };
  }

  function phoneHealthLevelWeight(level) {
    if (level === 'error') return 3;
    if (level === 'warning') return 2;
    return 1;
  }

  function maxPhoneHealthLevel(items) {
    return (items || []).reduce((best, item) => {
      const level = typeof item === 'string' ? item : item?.level;
      return phoneHealthLevelWeight(level) > phoneHealthLevelWeight(best) ? level : best;
    }, 'ok');
  }

  function isPhoneHealthBlockingSection(section) {
    if (!section) return false;
    if (section.id === 'phone_queue') return section.level === 'warning' || section.level === 'error';
    if (PHONE_OPTIONAL_HEALTH_SECTION_IDS.has(section.id)) return false;
    if (section.id === 'auth') return section.status === 'missing';
    if (section.id === 'direct_browser') return section.level !== 'ok';
    if (section.id === 'passkey_origin') return section.status === 'origin_mismatch';
    return section.level === 'error';
  }

  function mergedPhoneHealth() {
    const health = state.phoneHealth?.data;
    if (!health) return null;
    if (isOwnerIntent()) {
      const shim = window.CTMMobilePrincipalAccess;
      return window.CTMMobilePrincipalUiPolicy.selectOwnerHealth(state.auth, health, shim?.isOwnerActive?.() === true, isOwnerMutationBlocked(), shim?.getAccess?.()?.isOwnerActive?.() === true);
    }
    const queue = clientPhoneQueueSection();
    const baseSections = Array.isArray(health.sections) ? health.sections : [];
    const sections = [...baseSections, queue];
    const serverBlocking = Array.isArray(health.blocking_sections) ? health.blocking_sections : null;
    const blockingSections = [
      ...(serverBlocking || baseSections.filter(isPhoneHealthBlockingSection)),
      ...(isPhoneHealthBlockingSection(queue) ? [queue] : []),
    ];
    const diagnosticLevel = health.diagnostic_level || maxPhoneHealthLevel(sections);
    const level = maxPhoneHealthLevel(blockingSections);
    const degradedEnhancements = Array.isArray(health.degraded_enhancements)
      ? health.degraded_enhancements
      : baseSections.filter((section) => (
        !isPhoneHealthBlockingSection(section)
        && (section.level === 'warning' || section.level === 'error')
      ));
    return {
      ...health,
      level,
      state: level === 'error' ? 'blocked' : level === 'warning' ? 'degraded' : 'ready',
      diagnostic_level: diagnosticLevel,
      can_act_now: blockingSections.length === 0,
      blocking_sections: blockingSections,
      degraded_enhancements: degradedEnhancements,
      sections,
      queue,
    };
  }

  function phoneHealthTitle(health) {
    return window.CTMMobilePrincipalUiPolicy.phoneHealthTitle(health, isOwnerIntent());
  }

  function phoneHealthMessage(health) {
    return window.CTMMobilePrincipalUiPolicy.phoneHealthMessage(health, state.phoneHealth?.error || '', isOwnerIntent());
  }

  function compactPhoneHealthChips(health) {
    const owner = isOwnerIntent();
    if (!health && !owner) return '';
    const shim = window.CTMMobilePrincipalAccess;
    const current = owner && window.CTMMobilePrincipalUiPolicy.selectOwnerHealth(state.auth, health, shim?.isOwnerActive?.() === true, isOwnerMutationBlocked(), shim?.getAccess?.()?.isOwnerActive?.() === true);
    const ready = !!(current?.can_act_now === true && isOwnerPresentation() && !isOwnerMutationBlocked());
    return window.CTMMobilePrincipalUiPolicy.phoneHealthChipModels(health, owner, ready, clientPhoneQueueSection())
      .map(([label, tone]) => `<span class="mobile-health-chip ${tone || ''}">${esc(label)}</span>`).join('');
  }

  function phoneHealthStatusLabel(section) {
    const status = String(section?.status || '').replace(/_/g, ' ');
    return status ? status.charAt(0).toUpperCase() + status.slice(1) : '';
  }

  function phoneHealthSectionMeta(section) {
    const meta = section?.meta || {};
    if (section?.id === 'auth') {
      return Array.isArray(meta.task_profiles) && meta.task_profiles.length
        ? meta.task_profiles.join(' · ')
        : (meta.source || '');
    }
    if (section?.id === 'push') {
      if (!pushSupported()) return pushUnsupportedHelp();
      const count = Number(meta.active_subscription_count || 0);
      const last = Number(meta.last_delivery || 0);
      const failure = Number(meta.last_failure || 0);
      return [
        count ? `${count} active subscription${count === 1 ? '' : 's'}` : '',
        last ? `last delivered ${relativeAgeText(last)}` : '',
        failure ? `last failure ${relativeAgeText(failure)}` : '',
        meta.last_failure_reason ? String(meta.last_failure_reason) : '',
      ].filter(Boolean).join(' · ');
    }
    if (section?.id === 'direct_browser') return meta.origin || '';
    if (section?.id === 'passkey_origin') return meta.origin || '';
    if (section?.id === 'phone_queue') return section.message || '';
    return '';
  }

  function phoneHealthActionHtml(action, compact = false) {
    if (!action) return '';
    if (isOwnerIntent() && (['enable-push', 'test-push', 'register-passkey', 're-pair-origin'].includes(action.id) || String(action.href || '').startsWith('/m/claim'))) return '';
    if (action.id === 'enable-push' && !pushSupported()) return '';
    const label = esc(action.label || 'Open');
    if (action.href) {
      return `<a class="mobile-health-row-action" href="${esc(action.href)}">${label}</a>`;
    }
    if (action.id) {
      return `<button type="button" class="mobile-health-row-action" data-phone-health-action="${esc(action.id)}">${label}</button>`;
    }
    if (compact) return '';
    return '';
  }

  function renderPhoneAccessHealthCard(options = {}) {
    const health = mergedPhoneHealth();
    const ownerIntent = isOwnerIntent();
    const migration = state.originMigration;
    if (migration && !ownerIntent) {
      // × hidden until the origin/reason changes (keyed by origin + reason).
      const migrationKey = `${migration.origin || ''}|${migration.reason || ''}`;
      if (window.CtmNoticeDismiss?.isDismissed?.('origin-migration', migrationKey)) return '';
      const dismiss = window.CTMSessionChrome?.noticeDismissHtml?.({ id: 'origin-migration', key: migrationKey, label: 'Phone access', esc }) || '';
      return globalThis.CTMPhoneInstanceChange?.repairCardHtml?.({ migration, esc, dismiss }) ?? `
        <section id="phone-health-card" class="mobile-health-card phone-health-card full warning origin-migration-card" aria-label="Phone address changed">
          <div class="mobile-health-header">
            <span class="mobile-health-dot" aria-hidden="true"></span>
            <div class="mobile-health-copy">
              <div class="mobile-health-kicker">Phone access</div>
              <h3>Your phone address changed</h3>
              <p>Re-pair this phone from the new CTM URL. Your old Dev Tunnel URL can no longer be trusted for passkeys or cookies.</p>
            </div>
          </div>
          <div class="mobile-health-group-body phone-health-rows">
            <div class="mobile-health-row">
              <span class="mobile-health-row-dot" aria-hidden="true"></span>
              <span class="mobile-health-row-copy"><strong>Old URL</strong><span>${esc(migration.previous_origin || 'Previous tunnel URL')}</span></span>
            </div>
            <div class="mobile-health-row">
              <span class="mobile-health-row-dot" aria-hidden="true"></span>
              <span class="mobile-health-row-copy"><strong>New URL</strong><span>${esc(migration.origin || 'New tunnel URL')}</span></span>
            </div>
          </div>
          <div class="mobile-health-footer">
            ${dismiss}<button type="button" class="mobile-health-link button-link primary-action" data-phone-health-action="re-pair-origin">Re-pair this phone</button>
          </div>
        </section>
      `;
    }
    if (!health && !state.phoneHealth?.error && !ownerIntent) return '';
    const level = health?.level || 'warning';
    const title = ownerIntent ? phoneHealthTitle(health) : health ? phoneHealthTitle(health) : 'Phone access unavailable';
    const message = phoneHealthMessage(health);
    const isCompact = !!options.compact;
    const sectionSource = isCompact && health?.blocking_sections?.length
      ? health.blocking_sections
      : (health?.sections || []);
    const sections = sectionSource.slice(0, options.limit || 5);
    const rows = sections.map((section) => {
      const meta = phoneHealthSectionMeta(section);
      return `
        <div class="mobile-health-row">
          <span class="mobile-health-row-dot" aria-hidden="true"></span>
          <span class="mobile-health-row-copy">
            <strong>${esc(section.title || phoneHealthStatusLabel(section))}</strong>
            <span>${esc(meta || section.message || '')}</span>
          </span>
          ${phoneHealthActionHtml(section.action, !!options.compact)}
        </div>
      `;
    }).join('');
    return `
      <section id="phone-health-card" class="mobile-health-card phone-health-card ${isCompact ? 'compact' : 'full'} ${esc(level)}" aria-label="${ownerIntent ? 'Microsoft owner access health' : 'Phone access health'}">
        <div class="mobile-health-header">
          <span class="mobile-health-dot" aria-hidden="true"></span>
          <div class="mobile-health-copy">
            <div class="mobile-health-kicker">${ownerIntent ? 'Owner access' : 'Phone access'}</div>
            <h3>${esc(title)}</h3>
            <p>${esc(message)}</p>
            ${isCompact && (health || ownerIntent) ? `<div class="mobile-health-chip-row">${compactPhoneHealthChips(health)}</div>` : ''}
          </div>
        </div>
        ${rows && !isCompact ? `<div class="mobile-health-group-body phone-health-rows">${rows}</div>` : ''}
        <div class="mobile-health-footer">
          <button type="button" class="mobile-health-link button-link" data-phone-health-action="open-more">Open access details</button>
        </div>
      </section>
    `;
  }

  function bindPhoneHealthActions(root = document) {
    root.querySelectorAll('[data-phone-health-action]').forEach((node) => {
      node.addEventListener('click', (event) => {
        const action = node.dataset.phoneHealthAction;
        if (action === 'open-more') {
          event.preventDefault();
          openPrimaryTab('more');
        } else if (action === 'enable-push') {
          event.preventDefault();
          if (isOwnerIntent()) { toast('Push notifications are unavailable for Microsoft owner sign-in.', 'error'); return; }
          if (!pushSupported()) {
            state.push.loaded = true;
            state.push.supported = false;
            toast(pushUnsupportedHelp(), 'error');
            if (state.activeTab === 'more') renderMore();
            else if (state.activeTab === 'status') renderStatus();
            return;
          }
          enableNotifications().catch((err) => toast(err?.message || 'Could not enable notifications', 'error'));
        } else if (action === 're-pair-origin') {
          event.preventDefault();
          const targetOrigin = state.originMigration?.origin || '';
          try {
            const target = new URL('/m/claim', targetOrigin || window.location.origin);
            target.searchParams.set('reason', globalThis.CTMPhoneInstanceChange?.claimReason?.(state.originMigration) || 'origin_rotated');
            overlayNavigation.navigate(target.toString());
          } catch {
            overlayNavigation.navigate(`/m/claim?reason=${globalThis.CTMPhoneInstanceChange?.claimReason?.(state.originMigration) || 'origin_rotated'}`);
          }
        } else if (action === 'test-push') {
          event.preventDefault();
          if (isOwnerIntent()) { toast('Push notifications are unavailable for Microsoft owner sign-in.', 'error'); return; }
          (async () => {
            await api('/api/push/test', { method: 'POST', body: {} });
            toast('Test notification sent');
            await refreshPhoneHealth({ force: true });
            if (state.activeTab === 'status') renderStatus();
            if (state.activeTab === 'more') renderMore();
          })().catch((err) => toast(err?.message || 'Could not send test notification', 'error'));
        } else if (action === 'register-passkey') {
          event.preventDefault();
          if (isOwnerIntent()) { toast('Passkey registration is unavailable for Microsoft owner sign-in on mobile.', 'error'); return; }
          registerPasskeyForOrigin().catch((err) => toast(err?.message || 'Could not add passkey', 'error'));
        }
      });
    });
  }

  function remoteOutboxStorageLabel() {
    if (state.remoteOutboxStorage.indexedDbAvailable === false) return 'Local mirror only';
    if (!state.remoteOutboxStorage.indexedDbLoaded) return 'Opening durable queue';
    return 'Durable queue ready';
  }

  const remoteOutboxClientCopy = (code) => remoteSendErrorMessage({ code, payload: { error: code, code }, message: code }); // The row's own sentence and action both come from send-outcome.js
  const remoteOutboxRowAction = (entry) => window.CTMSendOutcome.rowAction(entry, { isMessage: remoteOutboxEntryIsMessage(entry) });
  function remoteOutboxEntryStatusLine(entry) {
    const line = window.CTMSendOutcome.statusLine(entry, { clientCopy: remoteOutboxClientCopy });
    if (line) return line;
    if (!navigator.onLine) return 'Waiting for phone network';
    if (entry?.lastError) {
      const delay = Math.max(0, Number(entry.nextAttemptAt || 0) - Date.now());
      return delay ? `${entry.lastError} · retry in ${Math.max(1, Math.ceil(delay / 1000))}s` : `${entry.lastError} · retrying now`;
    }
    const status = String(entry?.status || 'queued');
    if (status === 'sending') return deliveryCopy('sending_short', deliveryTarget(entry?.sessionId));
    if (status === 'retrying') return deliveryCopy('retrying', deliveryTarget(entry?.sessionId));
    return 'Queued on this phone';
  }

  function renderPhoneQueueCard() {
    const entries = state.remoteOutbox.slice()
      .sort((a, b) => Number(a.enqueuedAt || 0) - Number(b.enqueuedAt || 0));
    const storageError = state.remoteOutboxStorage.lastPersistError || '';
    const rows = entries.slice(0, 8).map((entry) => `
      <div class="phone-queue-row">
        <span class="phone-queue-row-main">
          <strong>${esc(remoteOutboxEntryNoun(entry))}</strong>
          <span>${esc(compactPath(entry.sessionId || 'session'))} · ${esc(remoteOutboxEntryStatusLine(entry))}</span>
        </span>
        <span class="phone-queue-row-actions">
          ${remoteOutboxRowAction(entry) ? `<button type="button" class="row-action secondary" data-remote-outbox-retry="${esc(entry.id)}"${!remoteOutboxManualCheckAllowed(entry) || pendingManualOutboxChecks.has(entry.id) ? ' disabled aria-disabled="true"' : ''}>${esc(remoteOutboxRowAction(entry))}</button>` : ''}
          <button type="button" class="row-action secondary" data-remote-outbox-remove="${esc(entry.id)}">Dismiss</button>
        </span>
      </div>
    `).join('');
    const more = entries.length > 8
      ? `<p class="more-section-copy">${entries.length - 8} more queued item${entries.length - 8 === 1 ? '' : 's'} hidden.</p>`
      : '';
    return `
      <section class="more-section-card phone-queue-card" aria-labelledby="more-phone-queue-title">
        <div class="more-section-head">
          <span>
            <span class="more-kicker">Queue</span>
            <h3 id="more-phone-queue-title">Phone send queue</h3>
          </span>
          <span class="state-chip ${entries.length ? 'waiting' : 'fresh'}">${esc(entries.length ? `${entries.length} queued` : 'Clear')}</span>
        </div>
        <p class="more-section-copy">${esc(remoteOutboxStorageLabel())}${storageError ? ' · ' + esc(storageError) : ''}</p>
        ${rows ? `<div class="phone-queue-list">${rows}</div>${more}` : `<div class="phone-queue-empty" role="status"><span class="push-unavailable-badge">Clear</span><span>${esc(deliveryCopy('queue_empty'))}</span></div>`}
      </section>
    `;
  }

  function bindRemoteOutboxActions(root = document) {
    // Both surfaces a parked send appears on refresh together; with no entry left the banner clears.
    const refreshViews = () => {
      renderMore(); renderUnifiedTimeline();
      if (!updateRemoteOutboxStatus() && !composerShowsRemoteSubmissionStatus()) clearComposerStatusForTyping();
    };
    root.querySelectorAll('[data-remote-outbox-retry]').forEach((node) => {
      node.addEventListener('click', () => {
        const lease = mobilePrivateLease;
        if (!mobilePrivateReady || !privateLeaseCurrent(lease)) return;
        const id = node.dataset.remoteOutboxRetry || '';
        const entry = state.remoteOutbox.find((item) => item.id === id);
        if (!entry || !remoteOutboxManualCheckAllowed(entry) || !entry.command || pendingManualOutboxChecks.has(id)) return;
        // Only a 'Send again' label mints a fresh id; a 'Check now' row falls through to the same-id replay below.
        if (String(entry.status || '') === 'not_delivered' && remoteOutboxRowAction(entry) === 'Send again') { requeueRemoteOutboxWithNewId(entry); refreshViews(); scheduleRemoteOutboxDrain(0); return; }
        const initialStatus = entry.status;
        let pinned;
        try {
          pinned = window.CTMMobileCommandOutcomePolicy.capture(entry.command).tuple;
          if (!window.CTMMobileCommandOutcomePolicy.same({ id: entry.id, type: entry.type, body: entry.body }, pinned)) return;
        } catch { return; }
        const principal = window.CTMMobilePrincipalUiPolicy.capturePrincipalIdentity(state.auth);
        const confirm = isOwnerIntent();
        const check = () => {
          if (!privateLeaseCurrent(lease) || state.remoteOutbox.find((item) => item === entry) !== entry || entry.status !== initialStatus
            || !window.CTMMobileCommandOutcomePolicy.same(entry.command, pinned)
            || !window.CTMMobileCommandOutcomePolicy.same({ id: entry.id, type: entry.type, body: entry.body }, pinned)
            || !window.CTMMobilePrincipalUiPolicy.samePrincipalIdentity(principal, window.CTMMobilePrincipalUiPolicy.capturePrincipalIdentity(state.auth))) return;
          entry.manualCheck = true;
          entry.status = 'queued';
          entry.lastError = '';
          entry.nextAttemptAt = Date.now();
          persistRemoteOutbox();
          if (!confirm) scheduleRemoteOutboxDrain(0);
          refreshViews();
          return true;
        };
        if (confirm) {
          const hold = { token: {}, entry, pinned, principal, initialStatus };
          pendingManualOutboxChecks.set(id, hold);
          if (approvalRecoveryCardCurrent(entry)) renderDetailAlert(state.activeSession);
          refreshViews();
          void Promise.resolve().then(check).finally(() => {
            if (pendingManualOutboxChecks.get(id) !== hold || !privateLeaseCurrent(lease)) return;
            const current = state.remoteOutbox.find((item) => item === entry) === entry;
            const samePrincipal = window.CTMMobilePrincipalUiPolicy.samePrincipalIdentity(principal, window.CTMMobilePrincipalUiPolicy.capturePrincipalIdentity(state.auth));
            if (current && !samePrincipal || current && isOwnerIntent() && (!isOwnerPresentation() || isOwnerMutationBlocked())) {
              window.CTMSendOutcome.apply(entry, { ok: false, error: 'principal_changed' }, { status: 400, clientCopy: remoteOutboxClientCopy });
              entry.manualCheck = false;
              persistRemoteOutbox();
            }
            pendingManualOutboxChecks.delete(id);
            if (approvalRecoveryCardCurrent(entry)) renderDetailAlert(state.activeSession);
            scheduleNextRemoteOutboxDrain();
            refreshViews();
          });
          return;
        }
        check();
      });
    });
    root.querySelectorAll('[data-remote-outbox-remove]').forEach((node) => {
      node.addEventListener('click', () => {
        removeRemoteOutboxEntry(node.dataset.remoteOutboxRemove || '');
        refreshViews();
      });
    });
  }

  function remoteOutboxManualCheckAllowed(entry) {
    if (!mobilePrivateReady || !privateLeaseCurrent() || !entry || !entry.command || !['queued', 'retrying', 'reconciling', 'not_delivered'].includes(entry.status)) return false;
    try {
      const pinned = window.CTMMobileCommandOutcomePolicy.capture(entry.command).tuple;
      return window.CTMMobileCommandOutcomePolicy.same({ id: entry.id, type: entry.type, body: entry.body }, pinned);
    } catch { return false; }
  }

  function maybeOpenDefaultStatusDetail(card) {
    if (!card?.id) return;
    if (state.activeTab !== 'status' || state.docViewer.open || isDetailOpen()) return;
    if (!isDetailSplitLayout()) return;
    if (state.statusDefaultDetail.suppressedSessionId === card.id) return;
    if (state.statusDefaultDetail.pendingSessionId === card.id) return;
    state.statusDefaultDetail.pendingSessionId = card.id;
    setTimeout(() => {
      const pendingId = state.statusDefaultDetail.pendingSessionId;
      state.statusDefaultDetail.pendingSessionId = '';
      if (!pendingId) return;
      if (state.activeTab !== 'status' || state.docViewer.open || isDetailOpen()) return;
      if (!isDetailSplitLayout()) return;
      if (state.statusDefaultDetail.suppressedSessionId === pendingId) return;
      openDetail(pendingId).catch(() => {});
    }, 0);
  }

  // Phone access is shown on Status only as a one-line strip, and only when it is degraded or blocked.
  function phoneAccessNeedsAttention() {
    if (state.originMigration) return true;
    const health = mergedPhoneHealth();
    if (!health) return !!state.phoneHealth?.error;
    return health.level === 'warning' || health.level === 'error';
  }

  function renderHomeAccessStrip() {
    if (!phoneAccessNeedsAttention()) return '';
    const health = mergedPhoneHealth();
    const title = state.originMigration ? (globalThis.CTMPhoneInstanceChange?.isInstanceChange?.(state.originMigration) ? globalThis.CTMPhoneInstanceChange.REPAIR_TITLE : 'Your phone address changed') : (health ? phoneHealthTitle(health) : 'Phone access unavailable');
    // The strip IS a <button>, so the × is a SIBLING inside `.home-access-row` (a
    // nested <button> is invalid HTML); key = title.
    const key = window.CtmNoticeDismiss?.normalizeKey?.(title) || title;
    if (window.CtmNoticeDismiss?.isDismissed?.('home-access', key)) return '';
    const dismiss = window.CTMSessionChrome?.noticeDismissHtml?.({ id: 'home-access', key, label: title, esc }) || '';
    return `<div class="home-access-row"><button class="home-access-strip ${esc(health?.level || 'warning')}" type="button" data-phone-health-action="open-more"><span class="home-access-text">${esc(title)}</span><span class="home-inactive-chevron" aria-hidden="true">›</span></button>${dismiss}</div>`;
  }

  // The counts row is three toggle buttons. The
  // selected one carries `selected` + aria-pressed="true"; the others aria-pressed="false". A tap runs
  // through the delegated status-content click handler (setHomeCountFilter) and toggles the filter off.
  function renderHomeCounts(view) {
    const c = view.counts;
    const sel = view.countFilter || '';
    const btn = (key, extra, label) => `<button class="home-count${extra ? ` ${extra}` : ''}${sel === key ? ' selected' : ''}" type="button" data-home-jump="${key}" aria-pressed="${sel === key ? 'true' : 'false'}">${label}</button>`;
    return `
      <div class="home-counts" role="group" aria-label="Session counts">
        ${btn('running', 'running', `<strong>${c.running}</strong> Running`)}
        ${btn('needs_you', 'needs', `<strong>${view.askNeedsYou != null ? view.askNeedsYou : c.needs_you}</strong> Asks`)}
        ${btn('recent', '', `<strong>${c.recent}</strong> Recent`)}
      </div>
    `;
  }

  // The one empty-state line a zero-match count filter draws.
  function homeCountEmptyText(filter) {
    const B = globalThis.CTMBoxFilter; return (B && B.emptyStateForStored ? B.emptyStateForStored(visibleStatusSessions(state.sessions), B.mergeMachines(state.standupMachines, state.machines)) : '') || (filter === 'running' ? 'Nothing running.' : filter === 'needs_you' ? 'Nothing needs you right now.' : filter === 'recent' ? 'No recent sessions.' : ''); // An unreachable SELECTED box says so instead of "Nothing running"; emptyStateForStored resolves the remembered id against this list FIRST, so a stored id that is no longer on offer answers '' (the list shows every card); box-filter.js owns the decision; line-NEUTRAL (public/m/app.js is at its file-size freeze)
  }

  // Under a count filter #status-body is ONE flat section for the selected bucket —
  // `section(key, rows)` with the bucket's own title, no program or user group heads — so the button's
  // count and the rendered list are the same number: nothing hides in a collapsed `<details>` (see
  // program-group-render.js), no group is painted open and so remembered as a gesture the owner never
  // made (program-collapse.js). Every card draws through homeCardUnitHtml; it draws a
  // worker whose lead is not itself filtered as a context-lead unit, so no card is a bare top-level row.
  function homeCountSectionsHtml(view) {
    const ordered = [];
    for (const key of SessionHomeBuckets.BUCKETS) ordered.push(...view.byBucket[key]);
    const rows = window.homeContextUnits(ordered.filter((card) => view.pinnedRootIds.has(card.id)).concat(ordered.filter((card) => !view.pinnedRootIds.has(card.id))), view.fullSessions || view.sessions, { dropLeadless: false }).map((card) => homeCardUnitHtml(card, view));
    return rows.length ? section(view.countFilter, view.countFilter === 'needs_you' && view.askNeedsYou != null ? Object.assign(rows, { cardCount: view.askNeedsYou }) : rows) : `<div class="empty-state">${esc(homeCountEmptyText(view.countFilter))}</div>`; // The pressed Asks flat section header names the SAME unit as the tile (view.askNeedsYou), exactly as the default view's bucketSection does — never the session-row count. In-place edit: public/m/app.js is line-frozen (net 0)
  }

  function statusDefaultCandidate(view) {
    for (const key of ['needs_you', 'running', 'recent', 'inactive']) {
      if (view.byBucket[key].length) return view.byBucket[key][0];
    }
    return null;
  }

  // The evidence the blocked page is judged from — never a caller-supplied
  // sentence, so an empty reason can no longer become "not paired". The classifier module owns
  // every blocked-page word and the chip; this file hands it the evidence and its own escaper.
  const phoneBlockedVerdict = () => globalThis.CTMPhoneBlockedState.classifyPhoneBlockedState({ authActionReason: state.authActionReason, privateScopeError: state.privateScopeError, httpStatus: Number(mobilePrivateStateRuntime?.snapshot?.()?.httpStatus), transientAuth: state.transientAuth, edgeCheck: state.edgeCheck, authenticated: state.auth?.authenticated === true, online: navigator.onLine !== false, host: location.host, machineName: phoneSelfOriginRow().displayName });

  // The stale private surfaces (a clickable approval card, the filter box) must not be live while the blocked card owns #status-body — even when their own owner repaints and re-shows them (public/m/owner-asks.js sets `hidden` itself), so the root class carries the guard; the ready path hands them back.
  function setPhoneBlockedSurfaces(blocked) {
    document.body.classList.toggle('phone-blocked', blocked);
    for (const id of ['owner-asks-host', 'home-search', 'home-box-filter']) { const node = $(id); if (!node) continue; if (blocked && !node.hidden) { node.hidden = true; node.dataset.phoneBlockedHid = '1'; } else if (!blocked && node.dataset.phoneBlockedHid) { node.hidden = false; delete node.dataset.phoneBlockedHid; } } // only what THIS guard hid is handed back: owner-asks.js and box-filter.js own their own empty-state `hidden`
  }

  function mobileAuthEmptyStateHtml(verdict) {
    return globalThis.CTMPhoneBlockedState.renderPhoneBlockedCard(verdict, { esc, rosterHtml: state.poolFailoverHtml || '', lastCheckAt: state.reachCheckAt, checking: !!state.reachChecking });
  }

  function renderStatus() {
    setPhoneBlockedSurfaces(!mobilePrivateReady); detailPauseNotice.sync(); // The ONE place the phone's private readiness is rendered also settles the open detail view's pause notice
    if (!mobilePrivateReady) {
      window.CTMMobileSessionRow.writeHtmlIfChanged($('status-head'), isEdgeBlockedNow() ? renderEdgeBlockNotice() : ''); // EVERY #status-head/#status-body write goes through the write-if-changed helper (public/m/session-row.js), so its stored last-markup never goes stale
      window.CTMMobileSessionRow.writeHtmlIfChanged($('status-body'), mobileAuthEmptyStateHtml(phoneBlockedVerdict()));
      $('status-content').removeAttribute('aria-busy');
      return;
    }
    const scrollRoot = $('app-main');
    const scrollAnchor = state.activeTab === 'status'
      ? captureScrollAnchor(scrollRoot, STATUS_SCROLL_ANCHOR_SELECTOR)
      : null;
    const view = buildHomeFilteredView(); const askRows = view.countFilter ? (view.fullSessions || []).filter((card) => SessionHomeBuckets.bucketForRow(card).bucket === 'needs_you') : (view.byBucket.needs_you || []); view.askNeedsYou = globalThis.CtmPhoneOwnerAsks?.needsYouAskTotal?.(askRows) ?? view.counts.needs_you; globalThis.CtmPhoneOwnerAsks?.noteNeedsYouSessions?.(askRows); // The ask unit counts the WHOLE needs-you list, so pressing Running/Recent no longer zeroes the Asks tile and pill. // The ONE phone need-you unit is open ASKS — public/m/owner-asks.js#needsYouAskTotal over the core ownerAskUnit — so this tile and the NEEDS YOU header agree with the pill. The second call hands the inbox the SAME rows, so its pill counts the same union. Appended to the existing statement, net 0 (public/m/app.js is line-frozen)
    syncHomeSearchControls(view); const openProgramIds = globalThis.CTMProgramCollapse ? globalThis.CTMProgramCollapse.openIds() : new Set(); globalThis.CTMBoxFilter?.render($('home-box-filter'), visibleStatusSessions(state.sessions), esc, render, globalThis.CTMBoxFilter.mergeMachines(state.standupMachines, state.machines), { selfLabel: globalThis.CTMBoxFilter.selfLabel(state.standupSelf, phoneSelfOriginRow()), countCard: (card) => SessionHomeBuckets.bucketForRow(card, Date.now()).bucket !== 'inactive' }); const groupOpenBase = (globalThis.CTMProgramCollapse && typeof globalThis.CTMProgramCollapse.groupExpandedMap === 'function') ? globalThis.CTMProgramCollapse.groupExpandedMap() : {}; view.phoneGroupOpen = Object.assign({}, groupOpenBase); for (const d of ($('status-content') || document).querySelectorAll('details.phone-group[data-group-id]')) { const gid = d.getAttribute('data-group-id'); if (d.open === true && groupOpenBase[gid] !== true && !view.searchActive && globalThis.CTMProgramCollapse && typeof globalThis.CTMProgramCollapse.setGroupOpen === 'function') { globalThis.CTMProgramCollapse.setGroupOpen(gid, true); } if (d.open !== (groupOpenBase[gid] === true)) view.phoneGroupOpen[gid] = d.open; } // This view's DOM (#status-content only: #agents-content keeps its own, possibly stale, copy of the same group, and reading it shut the group the user just opened here) is the truth for what is ON SCREEN, open AND shut (a close racing a repaint must not reopen from the store) -- but ONLY where a copy DIFFERS from the store: that difference is a user gesture whose `toggle` has not run yet, while a copy equal to the store carries nothing. A `<details>`'s `toggle` event is queued as its OWN task, so a repaint landing between the user's click on a group head's `<summary>` and that task replaces the open group with a collapsed one AND detaches the clicked node -- public/m/program-collapse.js#onToggle then never runs on it, so the store can miss the user's open. The read below keeps THAT render drawing it open (the store's remembered map is the base), but it remembers nothing: it holds only while some copy is still on screen in this view. So the open is ALSO written back into the store (CTMProgramCollapse.setGroupOpen) -- the gesture then survives a later render that can no longer see an open copy. The count filter no longer paints a single `<details>` (it draws one flat section, homeCountSectionsHtml), so no group can be force-opened by a render and this loop needs no count-filter guard; line-neutral: public/m/app.js sits exactly at its file-size freeze. the box chips under the search input (a Set is always passed, so a phone with no remembered group renders collapsed) -- all three statements are line-neutral: public/m/app.js sits exactly at its file-size freeze; the merged enabled-box list is the 5th arg (box-filter.js draws the away chip from it)
    if (!state.sessionsLoaded && state.sessions.length === 0) {
      window.CTMMobileSessionRow.writeHtmlIfChanged($('status-head'), '');
      window.CTMMobileSessionRow.writeHtmlIfChanged($('status-body'), renderSkeletonRows());
      $('status-content').setAttribute('aria-busy', 'true');
      return;
    }
    $('status-content').removeAttribute('aria-busy');
    view.workerPlan = homeWorkerPlan(view.sessions, view.fullSessions); // The plan is built over the drawn list against the WHOLE box+search list, so a worker whose lead sits in another section is a context lead, not a vanished row
    view.pinnedRootIds = sessionPins.partition(view.sessions).pinnedRootIds;
    const pinnedCards = view.sessions.filter((card) => view.pinnedRootIds.has(card.id));
    const pinnedRows = (typeof phoneProgramRowsHtml === 'function') ? phoneProgramRowsHtml(pinnedCards, { itemHtml: (card) => homeCardUnitHtml(card, view), escHtml: esc, expandedProgramIds: openProgramIds, groupExpandedMap: view.phoneGroupOpen, allCards: view.sessions, bucket: 'pinned' }) : pinnedCards.map((card) => homeCardUnitHtml(card, view)); // Program groups are collapsed unless the user opened them (public/m/program-collapse.js remembers which): allCards/bucket name the WHOLE list and this section, so a user group spanning buckets draws ONCE (in its rollup bucket's section) holding every member; a PINNED program's group is collapsed by default and remembers the user's collapse (line-neutral: public/m/app.js sits at its file-size freeze)
    const rowsFor = (key) => (typeof phoneProgramRowsHtml === 'function') ? phoneProgramRowsHtml(homeLeadCards(view, key), { itemHtml: (card) => homeCardUnitHtml(card, view), escHtml: esc, expandedProgramIds: openProgramIds, groupExpandedMap: view.phoneGroupOpen, allCards: view.sessions, bucket: key }) : homeLeadCards(view, key).map((card) => homeCardUnitHtml(card, view)); // One program group per bucket, same groupByProgram as the desktop (public/js/core/program-group-render.js): allCards/bucket (see pinnedRows above)
    const bucketSection = (key, emptyText) => { const cards = homeLeadCards(view, key); const rows = cards.length ? rowsFor(key) : []; if (rows.length) { const count = key === 'needs_you' && view.askNeedsYou != null ? view.askNeedsYou : view.counts[key]; const pinnedHere = (view.byBucket[key] || []).filter((card) => view.pinnedRootIds.has(card.id)).length; rows.cardCount = pinnedHere ? `${count} · ${pinnedHere} pinned above` : count; } const B = globalThis.CTMBoxFilter; const boxEmpty = (!cards.length && B && B.emptyStateForStored) ? B.emptyStateForStored(visibleStatusSessions(state.sessions), B.mergeMachines(state.standupMachines, state.machines)) : ''; const text = boxEmpty || emptyText; return rows.length || (text && !cards.length) ? section(key, rows, text) : ''; }; // While the selected box is unreachable boxEmpty names WHY every bucket is empty (box-filter.js owns the decision; needs-you/recent gain the same reach line): a section renders only when it HAS rows -- a bucket whose every card was hoisted into a group another section draws must not paint a header over an empty body; the running section keeps its "Nothing running" empty state while its bucket is genuinely empty (line-neutral: public/m/app.js sits exactly at its file-size freeze). The header shows its TILE's number (count: the one open-ask unit view.askNeedsYou for needs_you, else view.counts[key]) and names the cards drawn in the Pinned section above ("· N pinned above"), so the header and the tile always agree (the needs_you number is ASKS, not sessions)
    // Scroll content order: auth card, access strip, counts row (head), then the filter box, then the sections (body).
    const headWritten = window.CTMMobileSessionRow.writeHtmlIfChanged($('status-head'), [ // A render whose markup equals the last write keeps every node (no repaint for an unchanged standup)
      renderEdgeBlockNotice(),
      renderMobileAuthRecoveryCard(),
      renderHomeAccessStrip(),
      renderHomeCounts(view),
    ].join(''));
    const bodyWritten = window.CTMMobileSessionRow.writeHtmlIfChanged($('status-body'), view.countFilter
      ? homeCountSectionsHtml(view)
      : [
        pinnedRows.length ? section('Pinned', pinnedRows) : '',
        bucketSection('running', 'Nothing running'),
        bucketSection('needs_you'),
        bucketSection('recent'),
        homeLeadCards(view, 'inactive').length ? inactiveSection(homeLeadCards(view, 'inactive'), view) : '',
        leadlessWorkersSection(view),
        worktreeBranchesRow(view),
      ].join(''));
    if (headWritten) bindPhoneHealthActions($('status-head')); if (bodyWritten) bindPhoneHealthActions($('status-body')); // Bind per-node listeners ONLY on a rewritten element -- a kept node already has its one listener (no [data-phone-health-action] renders elsewhere in #status-content)
    restoreScrollAnchor(scrollRoot, scrollAnchor);
    renderStatusFreshness(); if (isForeground()) ageTicker.start(); // The stale line + is-stale are re-applied after every render (the head's own markup is written by writeHtmlIfChanged and never carries them). This is the BOOT arming — a page that is ALREADY visible at launch never fires a hidden->visible visibilitychange, so the shared row-age ticker is armed here (idempotent, and only while foreground, so hidden = stopped still holds).
    maybeOpenDefaultStatusDetail(statusDefaultCandidate(view));
  }

  // A count button toggles the count filter (tap the selected one to clear it), opens Status when
  // it is not already on screen, repaints, and puts the list top back in view. Replaces the old
  // jump-to-section path (jumpToHomeSection/homeSectionTargetKey), which only scrolled -- and silently
  // did nothing when the bucket section was not drawn (pinned/grouped layout).
  function setHomeCountFilter(key) {
    if (!/^(running|needs_you|recent)$/.test(key || '')) return;
    state.homeCountFilter = state.homeCountFilter === key ? '' : key;
    if (state.activeTab !== 'status' || state.docViewer.open || isDetailOpen()) openPrimaryTab('status');
    else renderStatus();
    const scroller = $('app-main');
    if (scroller && typeof scroller.scrollTo === 'function') scroller.scrollTo({ top: 0, behavior: 'auto' });
  }

  function mergeAttentionDismissalPayload(sessionId, payload = {}) {
    const id = String(sessionId || '').trim();
    const idx = findSessionIndex(id);
    if (idx < 0) return false;
    const dismissedAt = observedTimeMs(payload.attentionDismissedAt || payload.attention_dismissed_at || payload.dismissedAt);
    const dismissedInputAt = observedTimeMs(payload.attentionDismissedInputAt || payload.attention_dismissed_input_at || payload.dismissedInputAt);
    const lastInputAt = observedTimeMs(payload.lastUserPromptInputAt || payload.last_user_prompt_input_at || payload.lastInputAt);
    const active = !!(payload.attentionDismissedActive || payload.attention_dismissed_active || payload.dismissedToIdle || payload.dismissedToReady);
    const next = {
      ...state.sessions[idx],
      attentionDismissedAt: dismissedAt,
      attention_dismissed_at: dismissedAt,
      attentionDismissedInputAt: dismissedInputAt,
      attention_dismissed_input_at: dismissedInputAt,
      lastUserPromptInputAt: lastInputAt,
      last_user_prompt_input_at: lastInputAt,
      attentionDismissedActive: active,
      attention_dismissed_active: active,
      dismissedToReady: active,
      dismissedToIdle: active,
    };
    state.sessions[idx] = next;
    if (state.activeSession?.id === id) state.activeSession = next;
    return true;
  }

  async function dismissStatusCardToIdle(sessionId) {
    const lease = mobilePrivateLease;
    if (!privateLeaseCurrent(lease)) return false;
    const id = String(sessionId || '').trim();
    const card = findSession(id);
    if (!id || !card) {
      toast('This session is no longer in the status list.');
      return false;
    }
    if (!statusManuallyDismissibleCard(card)) {
      toast('Only Needs You sessions can be moved to Ready.');
      return false;
    }
    const previous = { ...card };
    state.dismissedStatusCards.set(id, {
      dismissedAt: Date.now(),
      agentOutputMs: sessionAgentOutputMs(card),
    });
    saveDismissedStatusCards();
    mergeAttentionDismissalPayload(id, {
      attentionDismissedAt: Date.now(),
      attentionDismissedInputAt: observedTimeMs(card.lastUserPromptInputAt || card.last_user_prompt_input_at),
      lastUserPromptInputAt: observedTimeMs(card.lastUserPromptInputAt || card.last_user_prompt_input_at),
      attentionDismissedActive: true,
    });
    renderStatus();
    if (state.activeSession?.id === id) updateDetailChrome(state.activeSession);
    try {
      const payload = await api(`/api/sessions/${encodeURIComponent(id)}/attention-dismiss`, {
        method: 'POST',
        body: { dismissed: true },
      });
      if (!privateLeaseCurrent(lease)) return false;
      mergeAttentionDismissalPayload(id, payload);
      renderStatus();
      if (state.activeSession?.id === id) updateDetailChrome(state.activeSession);
      toast('Moved to Ready until the next prompt starts.');
      return true;
    } catch (err) {
      if (!privateLeaseCurrent(lease)) return false;
      state.dismissedStatusCards.delete(id);
      saveDismissedStatusCards();
      const idx = findSessionIndex(id);
      if (idx >= 0) state.sessions[idx] = previous;
      if (state.activeSession?.id === id) state.activeSession = previous;
      renderStatus();
      if (state.activeSession?.id === id) updateDetailChrome(state.activeSession);
      toast(`Could not dismiss: ${err.message || err}`);
      return false;
    }
  }

  async function restoreDismissedStatusCard(sessionId) {
    const lease = mobilePrivateLease;
    if (!privateLeaseCurrent(lease)) return false;
    const id = String(sessionId || '').trim();
    if (!id) return false;
    state.dismissedStatusCards.delete(id);
    saveDismissedStatusCards();
    mergeAttentionDismissalPayload(id, {
      attentionDismissedAt: 0,
      attentionDismissedInputAt: 0,
      attentionDismissedActive: false,
    });
    renderStatus();
    if (state.activeSession?.id === id) updateDetailChrome(state.activeSession);
    try {
      const payload = await api(`/api/sessions/${encodeURIComponent(id)}/attention-dismiss`, {
        method: 'POST',
        body: { dismissed: false },
      });
      if (!privateLeaseCurrent(lease)) return false;
      mergeAttentionDismissalPayload(id, payload);
      renderStatus();
      if (state.activeSession?.id === id) updateDetailChrome(state.activeSession);
      toast('Restored to live status.');
      return true;
    } catch (err) {
      if (!privateLeaseCurrent(lease)) return false;
      scheduleRefresh(300);
      toast(`Could not restore: ${err.message || err}`);
      return false;
    }
  }

  function eventClosest(event, selector) {
    const directTarget = event?.target;
    if (directTarget && typeof directTarget.closest === 'function') {
      const direct = directTarget.closest(selector);
      if (direct) return direct;
    }
    if (typeof event?.composedPath === 'function') {
      for (const item of event.composedPath()) {
        if (item && typeof item.closest === 'function') {
          const match = item.closest(selector);
          if (match) return match;
        }
      }
    }
    const x = Number(event?.clientX);
    const y = Number(event?.clientY);
    if (Number.isFinite(x) && Number.isFinite(y) && (x !== 0 || y !== 0)) {
      if (typeof document.elementsFromPoint === 'function') {
        for (const hit of document.elementsFromPoint(x, y)) {
          if (hit && typeof hit.closest === 'function') {
            const match = hit.closest(selector);
            if (match) return match;
          }
        }
      }
      const hit = document.elementFromPoint(x, y);
      if (hit && typeof hit.closest === 'function') return hit.closest(selector);
    }
    return null;
  }

  function eventPathClosest(event, selector) {
    const directTarget = event?.target;
    if (directTarget && typeof directTarget.closest === 'function') {
      const direct = directTarget.closest(selector);
      if (direct) return direct;
    }
    if (typeof event?.composedPath === 'function') {
      for (const item of event.composedPath()) {
        if (item && typeof item.closest === 'function') {
          const match = item.closest(selector);
          if (match) return match;
        }
      }
    }
    return null;
  }

  function statusRowActionAtEventPoint(row, event) {
    if (!row || typeof row.querySelectorAll !== 'function') return null;
    const x = Number(event?.clientX);
    const y = Number(event?.clientY);
    if (!Number.isFinite(x) || !Number.isFinite(y) || (x === 0 && y === 0)) return null;
    const actions = row.querySelectorAll('[data-wake-session]');
    for (const action of actions) {
      const rect = action.getBoundingClientRect();
      if (x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom) return action;
    }
    return null;
  }

  function handlePrimaryNavClick(event) {
    const nav = eventPathClosest(event, '.nav-item[data-tab]');
    if (!nav) return;
    const tab = nav.dataset.tab;
    if (!/^(status|agents|memda|search|more)$/.test(tab || '')) return;
    event.preventDefault();
    openPrimaryTab(tab);
  }

  function handleOpenSessionKeydown(event) {
    if (event.key !== 'Enter' && event.key !== ' ') return;
    const open = event.target?.closest?.('[data-open-session-action], [data-open-session], [data-open-worktree-session]');
    if (!open || event.target?.closest?.('button, a, input, select, textarea, [contenteditable="true"]')) return;
    event.preventDefault();
    openDetail(open.dataset.openSessionAction || open.dataset.openSession || open.dataset.openWorktreeSession);
  }

  function handleStatusSummaryClick(event) {
    const tile = event.target?.closest?.('[data-home-jump]');
    if (!tile) return;
    setHomeCountFilter(tile.dataset.homeJump);
  }

  function setHomeSearchQuery(value) {
    state.homeSearchQuery = String(value || '');
    if (state.activeTab === 'status') renderStatus();
  }

  function clearHomeSearch() {
    if (!state.homeSearchQuery) return;
    state.homeSearchQuery = '';
    if (state.activeTab === 'status') renderStatus();
    $('home-search-input')?.focus();
  }

  function handleHomeSearchKeydown(event) {
    if (event && event.key === 'Escape' && state.homeSearchQuery) {
      event.preventDefault();
      event.stopPropagation();
      clearHomeSearch();
    }
  }

  function searchResultTitle(item) { return CTMMobileSessionTitleView.searchHitTitle(item); } // A search hit's title is its titleView, through the phone's one reader.

  function searchResultId(item) {
    return String(item?.sessionId || item?.id || '').trim();
  }

  function searchMatchLabel(field) {
    const key = String(field || '').trim().toLowerCase();
    if (!key) return 'Match';
    if (['aititle', 'ai_title', 'displaytitle', 'display_title', 'title'].includes(key)) return 'Title';
    if (['firstmessage', 'first_message', 'prompt', 'prompts', 'user', 'user_message'].includes(key)) return 'Prompt';
    if (['cwd', 'project', 'projectpath', 'project_path', 'path', 'branch', 'gitbranch', 'git_branch'].includes(key)) return 'Path';
    if (['message', 'messages', 'assistant', 'conversation', 'transcript', 'content'].includes(key)) return 'Transcript';
    if (key.includes('semantic')) return 'Semantic';
    return key.replace(/[_-]+/g, ' ').replace(/\b\w/g, (ch) => ch.toUpperCase()).slice(0, 18);
  }

  function searchSourcesSummary(sources) {
    if (!sources || typeof sources !== 'object') return '';
    const labels = {
      analysisFts: 'Title',
      messageFts: 'Transcript',
      ids: 'ID',
      metadata: 'Metadata',
      codex: 'Codex log',
      semantic: 'Semantic',
    };
    return Object.entries(labels)
      .map(([key, label]) => {
        const count = Number(sources[key] || 0);
        return count > 0 ? `${label} ${count}` : '';
      })
      .filter(Boolean)
      .join(' · ');
  }

  function searchSuggestionItems() {
    const sessions = (state.sessions || []).slice();
    const byActivity = sessions.sort((a, b) => {
      const ta = Date.parse(a.lastActivity || a.updatedAt || a.modifiedAt || '') || 0;
      const tb = Date.parse(b.lastActivity || b.updatedAt || b.modifiedAt || '') || 0;
      return tb - ta;
    });
    const seen = new Set();
    const groups = [
      { title: 'Branches', items: [] },
      { title: 'Recent sessions', items: [] },
      { title: 'Projects', items: [] },
    ];
    const add = (group, value, meta, queryValue = value) => {
      const label = String(value || '').trim();
      const query = String(queryValue || value || '').trim();
      if (!label) return;
      const key = `${group.title}:${label.toLowerCase()}`;
      if (seen.has(key)) return;
      seen.add(key);
      group.items.push({ label, query, meta });
    };
    for (const card of byActivity) {
      const branch = String(card.branch || card.gitBranch || card.worktreeStatus?.branch || '').trim();
      if (branch && !['main', 'master'].includes(branch) && groups[0].items.length < 5) {
        add(groups[0], branch, 'branch');
      }
      if (groups[1].items.length < 5) {
        add(groups[1], card.title || card.goal || card.id, relativeAgeText(card.lastActivity, 'recent'));
      }
      if (groups[2].items.length < 5) {
        const path = card.project || card.cwd || card.projectPath || '';
        add(groups[2], compactPath(path), 'project', path);
      }
    }
    return groups.filter((group) => group.items.length);
  }

  function renderSearchSuggestions(query) {
    const target = $('search-suggestions');
    if (!target) return;
    const clean = String(query || '').trim();
    if (clean.length >= 2) {
      target.innerHTML = '';
      target.hidden = true;
      return;
    }
    const groups = searchSuggestionItems();
    target.hidden = false;
    if (!groups.length) {
      target.innerHTML = `
        <div class="search-empty-panel">
          <strong>Search everything CTM knows about sessions.</strong>
          <span>Titles, prompts, transcript text, branches, and project paths all work here.</span>
        </div>
      `;
      return;
    }
    target.innerHTML = groups.map((group) => `
      <section class="search-suggestion-group">
        <div class="search-suggestion-title">${esc(group.title)}</div>
        <div class="search-suggestion-chips">
          ${group.items.map((item) => `
            <button class="search-suggestion-chip" type="button" data-search-suggestion="${esc(item.query)}">
              <span>${esc(item.label)}</span>
              <small>${esc(item.meta || '')}</small>
            </button>
          `).join('')}
        </div>
      </section>
    `).join('');
  }

  function renderSearchResult(item) {
    const id = searchResultId(item);
    const badge = providerBadge(item || {});
    const title = searchResultTitle(item);
    const match = searchMatchLabel(item?._matchField || item?.matchField || item?.match_field);
    const preview = String(item?._matchSnippet || item?.matchSnippet || item?.firstMessage || item?.goal || '').trim();
    const meta = [
      item?.agent || item?.provider || '',
      compactPath(item?.cwd || item?.project || item?.projectPath || ''),
      item?.gitBranch || item?.branch ? `branch ${item.gitBranch || item.branch}` : '',
      relativeAgeText(item?.modifiedAt || item?.updatedAt || item?.timestamp || item?.lastActivity),
    ].filter(Boolean).join(' · ');
    return `
      <button class="result-row search-result-row" type="button" data-open-session="${esc(id)}">
        <span class="rail ready_review"></span>
        <span class="result-main">
          <span class="search-result-title-line">
            <span class="result-title">${esc(title)}</span>
            ${badge}${phoneMachineChip(item)}
          </span>
          <span class="result-meta">${esc(meta)}</span>
          <span class="search-match-chip">${esc(match)}</span>
          ${preview ? `<span class="result-preview">${esc(preview)}</span>` : ''}
        </span>
      </button>
    `;
  }

  function syncSearchControls() {
    const input = $('search-input');
    const shell = document.querySelector('.mobile-search-shell');
    const status = $('search-status');
    const query = state.search.query || '';
    const clean = query.trim();
    if (input && input.value !== query) input.value = query;
    if (shell) shell.classList.toggle('has-query', !!clean);
    if (!status) return;
    if (state.search.loading) {
      status.textContent = `Searching "${clean}"...`;
    } else if (state.search.error) {
      status.textContent = 'Search needs attention';
    } else if (!clean) {
      status.textContent = 'Search title, prompt text, transcript, branch, or path.';
    } else if (clean.length < 2) {
      status.textContent = 'Type one more character.';
    } else {
      const count = Number(state.search.total || state.search.results.length || 0);
      status.textContent = `${count} ${count === 1 ? 'match' : 'matches'}`;
    }
  }

  function renderSearch() {
    syncSearchControls();
    const query = String(state.search.query || '').trim();
    const out = $('search-content');
    renderSearchSuggestions(query);
    if (!out) return;
    if (!query) {
      out.innerHTML = `
        <div class="search-empty-panel">
          <strong>Start with what you remember.</strong>
          <span>Try a phrase from a prompt, a branch name, a task title, or a folder like <code>tax</code>.</span>
        </div>
      `;
      return;
    }
    if (query.length < 2) {
      out.innerHTML = '<div class="empty-state">Type at least two characters to search CTM sessions.</div>';
      return;
    }
    if (state.search.loading) {
      out.innerHTML = '<div class="empty-state">Searching CTM sessions...</div>';
      return;
    }
    if (state.search.error) {
      out.innerHTML = `<div class="error-state">${esc(state.search.error)}</div>`;
      return;
    }
    const rows = (state.search.results || []).map(renderSearchResult);
    // Name the computers the fleet search did NOT cover, one muted line each (box-filter.js owns the rule).
    const coverage = globalThis.CTMBoxFilter ? globalThis.CTMBoxFilter.fleetCoverageLines(state.search.machines) : [];
    const coverageHtml = coverage.map((line) => `<div class="result-meta">${esc(line)}</div>`).join('');
    if (!rows.length) {
      out.innerHTML = `
        <div class="search-empty-panel">
          <strong>No matches for "${esc(query)}".</strong>
          <span>Try a shorter phrase, a project folder, or a branch name from the suggestions above.</span>
        </div>
        ${coverageHtml}
      `;
      return;
    }
    const sourceSummary = searchSourcesSummary(state.search.sources);
    out.innerHTML = `
      <section class="search-result-summary" aria-label="Search result summary">
        <strong>${esc(String(state.search.total || rows.length))} ${Number(state.search.total || rows.length) === 1 ? 'match' : 'matches'}</strong>
        ${sourceSummary ? `<span>${esc(sourceSummary)}</span>` : ''}
      </section>
      ${coverageHtml}
      ${rows.join('')}
    `;
  }

  function setSearchQuery(value, opts = {}) {
    const query = String(value || '');
    state.search.query = query;
    state.search.error = '';
    clearTimeout(state.searchTimer);
    if (state.activeTab === 'search') renderSearch();
    if (opts.schedule === false) return;
    state.searchTimer = setTimeout(() => runSearch(query), 250);
  }

  function clearSearch() {
    clearTimeout(state.searchTimer);
    state.search.query = '';
    state.search.loading = false;
    state.search.error = '';
    state.search.hasSearched = false;
    state.search.lastQuery = '';
    state.search.results = [];
    state.search.total = 0;
    state.search.sources = null; state.search.machines = []; // Clearing the query clears the fleet coverage lines with it
    if (state.activeTab === 'search') renderSearch();
    $('search-input')?.focus();
  }

  function handleSearchKeydown(event) {
    if (event && event.key === 'Escape' && state.search.query) {
      event.preventDefault();
      event.stopPropagation();
      clearSearch();
    }
  }

  function applySearchSuggestion(value) {
    setSearchQuery(value, { schedule: false });
    $('search-input')?.focus();
    runSearch(value);
  }

  function renderAgents() {
    if (!state.sessionsLoaded && state.sessions.length === 0) {
      $('agents-content').innerHTML = renderSkeletonRows();
      return;
    }
    // Same worker tree as Home: workers nest under their lead; lead-less ones share one group.
    const boxSessions = globalThis.CTMBoxFilter ? globalThis.CTMBoxFilter.filterCards(state.sessions, undefined, globalThis.CTMBoxFilter.mergeMachines(state.standupMachines, state.machines)) : state.sessions; const view = { tokens: [], workerPlan: homeWorkerPlan(boxSessions) }; // The Agents tab draws the same box selection as Home (public/m/box-filter.js); two statements on one line because public/m/app.js sits exactly at its file-size freeze; the merged enabled-box list is the 3rd arg
    view.pinnedRootIds = sessionPins.partition(boxSessions).pinnedRootIds;
    if (typeof stampProgramRowDisplay === 'function') stampProgramRowDisplay(boxSessions, { bucketOf: cardBucket, ownOf: verdictPillForCard }); // The Agents tab has no sections, so this drives the EM card's pill + rail only
    const pinned = boxSessions.filter((card) => view.pinnedRootIds.has(card.id));
    const leadCards = boxSessions.filter((card) => !view.workerPlan.workerIds.has(card.id) && !view.pinnedRootIds.has(card.id));
    const unitHtml = (card) => homeCardUnitHtml(card, view); const openProgramIds = globalThis.CTMProgramCollapse ? globalThis.CTMProgramCollapse.openIds() : new Set(); const groupOpenBase = (globalThis.CTMProgramCollapse && typeof globalThis.CTMProgramCollapse.groupExpandedMap === 'function') ? globalThis.CTMProgramCollapse.groupExpandedMap() : {}; view.phoneGroupOpen = Object.assign({}, groupOpenBase); for (const d of ($('agents-content') || document).querySelectorAll('details.phone-group[data-group-id]')) { const gid = d.getAttribute('data-group-id'); if (d.open !== (groupOpenBase[gid] === true)) view.phoneGroupOpen[gid] = d.open; } // The same on-screen DOM read as renderStatus, scoped to #agents-content -- the Agents tab draws the same user-group layer, so its repaint must carry the open group too. Line-neutral: public/m/app.js sits exactly at its file-size freeze
    const pinnedRows = (typeof phoneProgramRowsHtml === 'function') ? phoneProgramRowsHtml(pinned, { itemHtml: unitHtml, escHtml: esc, expandedProgramIds: openProgramIds, groupExpandedMap: view.phoneGroupOpen, allCards: boxSessions, bucket: 'pinned' }) : pinned.map(unitHtml); // The Agents tab's PINNED group is collapsed by default and remembers the user's collapse (line-neutral): allCards/bucket name the WHOLE list and this section, so a shared user group draws once here
    const rows = (typeof phoneProgramRowsHtml === 'function') ? phoneProgramRowsHtml(leadCards, { itemHtml: unitHtml, escHtml: esc, expandedProgramIds: openProgramIds, groupExpandedMap: view.phoneGroupOpen, allCards: boxSessions, bucket: 'all' }) : leadCards.map(unitHtml); // The Agents tab groups by program the same way Home does: allCards/bucket 'all' draws every unpinned user group exactly once in this flat list
    const leadless = leadlessWorkersSection(view);
    $('agents-content').innerHTML = rows.length || pinnedRows.length || leadless ? (pinnedRows.length ? section('Pinned', pinnedRows) : '') + rows.join('') + leadless : '<div class="empty-state">No CTM sessions are available.</div>'; // Both the empty state and the Pinned section are keyed on the ROWS actually drawn, so a pinned card hoisted into a group the flat list draws can never leave a header (or a blank tab) over nothing
  }

  // The service-health banner's
  // markup, its escaping and its open-signature live in public/m/memda-health.js, loaded before this
  // file. This stays ONE thin wrapper so public/m/app.js keeps its file-size freeze.
  function memdaHealthHtml() {
    const health = state.memda.health;
    const alerts = state.memda.alerts || [];
    if (!health || (!alerts.length && health.level === 'ok')) return '';
    const module = window.CTMMemdaHealth;
    if (!module) return '';
    return module.html(health, alerts, {
      test: state.memda.healthTest,
      esc,
      open: state.memda.healthBannerOpenSig === module.signature(health, alerts),
    });
  }

  // The two label helpers private-health-actions.js is handed (it reads them off this app's own
  // state); they now delegate to the shared module so those words live in exactly one place.
  function memdaHealthProviderLabel(provider) { return window.CTMMemdaHealth ? window.CTMMemdaHealth.providerLabel(provider) : provider; }

  function memdaHealthSkillName(item) { return window.CTMMemdaHealth ? window.CTMMemdaHealth.skillName(item) : ''; }

  // ── Memda surface ───────────────────────────────────────────
  // The MEMDA tab mounts the SAME shell + seven native views the desktop panel mounts
  // (`public/js/memda/*`), over a transport that reaches Memda through this phone's leased
  // private API instead of a same-origin fetch. The chat send path is the phone's own durable
  // relay outbox, so a message written here lands in the same Memda thread the desktop shows.
  // The shell is created ONCE and kept: it owns its own DOM (subnav + body) and every view
  // re-renders itself, so a phone re-render must never rebuild it. It is destroyed when the
  // private lease goes away (invalidateMobilePrivateState) and rebuilt for the next lease — the
  // same lifecycle as the rest of the tab. (`var`, not `let`: invalidateMobilePrivateState —
  // defined far above — tears the shell down, and a module-scope `let` read before its
  // initializer would be a TDZ throw.)
  var memdaShell = null;
  var memdaShellLease = null;

  function memdaShellViews() {
    return window.MemdaShell && typeof window.MemdaShell.defaultViews === 'function'
      ? window.MemdaShell.defaultViews(window)
      : [];
  }

  function destroyMemdaShell() {
    if (!memdaShell) return;
    try {
      memdaShell.destroy();
    } catch (err) {
      console.warn('[memda-shell] destroy failed', err);
    }
    memdaShell = null;
    memdaShellLease = null;
  }

  function mountMemdaShell(container) {
    if (!window.MemdaShell || typeof window.MemdaShell.create !== 'function'
      || !window.MemdaTransport || typeof window.MemdaTransport.phone !== 'function') {
      container.innerHTML = '<div class="empty-state">The Memda surface failed to load. Reload this page.</div>';
      return;
    }
    const root = document.createElement('div');
    root.id = 'memda-shell-root';
    root.className = 'memda-shell-root';
    const healthSlot = document.createElement('div');
    healthSlot.id = 'memda-health-slot';
    healthSlot.className = 'memda-health-slot';
    container.replaceChildren(healthSlot, root);
    memdaShellLease = mobilePrivateLease;
    memdaShell = window.MemdaShell.create({
      root,
      surface: 'phone',
      // The transport prefixes '/api/memda' itself; `api()` is this phone's
      // leased private request (it validates the lease on every call).
      api: window.MemdaTransport.phone({
        request: (path, options) => api(path, options),
      }, {
        // Chat sends ride the durable relay outbox (memda.send_message), so a
        // message typed on the phone is delivered even if the page is closed
        // before Memda answers.
        relaySend: (type, body) => enqueueRemoteReply(type, body),
        // The outbox delivery result is the server's answer to this turn — its
        // reply, or the failure (e.g. the provider rejected its credential) —
        // so the conversation shows it instead of polling to the timeout.
        relayOutcome: (entry) => memdaRelayOutcome(entry),
      }),
      views: memdaShellViews(),
      initialView: 'chat',
    });
  }

  function renderMemda() {
    const container = $('memda-content');
    if (!container) return;
    if (!memdaShell || memdaShellLease !== mobilePrivateLease) {
      destroyMemdaShell();
      mountMemdaShell(container);
    }
    // The service-health card stays outside the shell (it is phone-only: relay
    // and push health, not a Memda view). It is re-rendered, never re-parented.
    const health = $('memda-health-slot');
    if (health) health.innerHTML = memdaHealthHtml();
  }

  let moreModulePromise = null;

  function moreContext() {
    return {
      $,
      api,
      bindPhoneHealthActions,
      bindRemoteOutboxActions,
      capturePrivateLease: () => mobilePrivateReady && privateLeaseCurrent(mobilePrivateLease) ? mobilePrivateLease : null,
      compactPath,
      disableNotifications,
      enableNotifications,
      esc,
      isOwnerIntent, isOwnerPresentation,
      isPrivateLeaseCurrent: privateLeaseCurrent,
      capturePrincipalIdentity: () => window.CTMMobilePrincipalUiPolicy.capturePrincipalIdentity(state.auth), samePrincipalIdentity: window.CTMMobilePrincipalUiPolicy.samePrincipalIdentity,
      authRecoveryTrace: () => mobileRecoveryTrace.read(),
      recordAuthRecovery,
      logoutOwnerSession: async () => {
        const lease = mobilePrivateLease;
        const access = window.CTMMobilePrincipalAccess?.getAccess?.();
        if (!isOwnerPresentation() || !access || typeof access.logout !== 'function') {
          mobileOwnerRetryableFailure({ code: 'owner_auth_unavailable' });
          throw new Error('Microsoft owner sign-out is unavailable. Please try again.');
        }
        const loggedOut = await access.logout();
        if (!loggedOut) throw new Error('Could not end the Microsoft owner session.');
        if (privateLeaseCurrent(lease)) invalidateMobilePrivateState(lease);
        purgeMobileAppCaches();
        return true;
      },
      mergedPhoneHealth,
      mobileDisplayMode,
      openReview,
      purgeMobileAppCaches,
      pushEligibilitySummary,
      pushSupported,
      refreshPhoneHealth,
      registerPasskeyForOrigin,
      relativeAgeText,
      renderMore,
      renderPhoneAccessHealthCard,
      renderPhoneQueueCard,
      sendTestNotification: (lease) => privatePushActions.sendTestNotification(lease),
      savePushSettings,
      setConnection,
      state,
      toast,
    };
  }

  function loadMoreModule() {
    if (!moreModulePromise) {
      moreModulePromise = import(`./more.js?v=${encodeURIComponent(MOBILE_ASSET_VERSION)}`);
    }
    return moreModulePromise;
  }

  function renderMore() {
    const container = $('more-content');
    if (container && !container.dataset.moreLoaded) {
      container.innerHTML = '<div class="more-shell"><p class="more-section-copy">Loading...</p></div>';
    }
    loadMoreModule()
      .then((mod) => {
        if (container) container.dataset.moreLoaded = '1';
        mod.renderMore(moreContext());
        // The Machines card is part of More on the phone, exactly as it is part of
        // Settings on the desktop. more.js owns #more-content and rewrites it wholesale, so the card
        // is (re)appended after each of its renders.
        renderPhoneMachinesCard();
      })
      .catch((err) => {
        if (container) {
          container.innerHTML = `<div class="more-shell"><p class="more-section-copy">Could not load More: ${esc(err?.message || 'Unknown error')}</p></div>`;
        }
      });
  }

  function render() {
    if (state.activeTab === 'status') renderStatus();
    else if (state.activeTab === 'agents') renderAgents();
    else if (state.activeTab === 'memda') renderMemda();
    else if (state.activeTab === 'search') renderSearch();
    else if (state.activeTab === 'more') renderMore(); globalThis.CTMMobileSessionGroups?.paint?.(); // Every app re-render repaints the open group sheet (its node sits OUTSIDE #status-body, so the tab render above never touches it); appended to an existing line, net 0 (public/m/app.js sits exactly at its file-size freeze)
  }

  function normalizeCachedWorktreeStatus(worktree) {
    return mobilePrivateCache?.normalizeCachedWorktreeStatus(worktree) || null;
  }

  function normalizeCachedSessionCard(card) {
    return mobilePrivateCache?.normalizeCachedSessionCard(card) || null;
  }

  function persistSessionSnapshot() {
    return mobilePrivateCache?.persistSessionSnapshot() || false;
  }

  function clearSessionSnapshotCache() {
    return mobilePrivateCache?.clearSessionSnapshotCache() || false;
  }

  function purgeMobileAppCaches(options = {}) {
    if (!options.keepVisibleState) clearSessionSnapshotCache();
    try {
      if (navigator.serviceWorker?.controller) {
        navigator.serviceWorker.controller.postMessage({ type: 'CTM_PURGE_CACHES' });
      }
    } catch { /* expected: service-worker controllers can detach during cache purge */ }
  }

  function persistDetailTimelineSnapshot(sessionId, messages = [], opts = {}) {
    return mobilePrivateCache?.persistDetailTimelineSnapshot(sessionId, messages, opts) || false;
  }

  function readDetailTimelineEntry(sessionId) {
    return mobilePrivateCache?.readDetailTimelineEntry(sessionId) || null;
  }

  function restoreDetailTimelineSnapshot(card, opts = {}) {
    // The restore answers {restored, etag}; the absent-module fallback keeps that shape.
    return mobilePrivateCache?.restoreDetailTimelineSnapshot(card, opts) || { restored: false, etag: null };
  }

  function consumeFullStandupRefreshRequest() {
    try {
      const raw = localStorage.getItem(MOBILE_FORCE_FULL_REFRESH_KEY);
      if (!raw) return '';
      localStorage.removeItem(MOBILE_FORCE_FULL_REFRESH_KEY);
      const parsed = JSON.parse(raw);
      const ageMs = Date.now() - Number(parsed?.at || 0);
      if (!Number.isFinite(ageMs) || ageMs < 0 || ageMs > 10 * 60 * 1000) return '';
      return String(parsed?.reason || 'requested');
    } catch {
      try { localStorage.removeItem(MOBILE_FORCE_FULL_REFRESH_KEY); } catch { /* expected: privacy mode may deny stale marker cleanup */ }
      return '';
    }
  }

  function restoreSessionSnapshot() {
    return mobilePrivateCache?.restoreSessionSnapshot() || false;
  }

  function standupRequestPath(opts = {}) {
    if (opts.forceFull) return '/api/sessions/standup';
    const revision = String(state.standupRevision || '').trim();
    return revision
      ? `/api/sessions/standup?since=${encodeURIComponent(revision)}`
      : '/api/sessions/standup';
  }

  function applyStandupSnapshot(standup) {
    if (!standup || typeof standup !== 'object') return false;
    state.standupGeneratedAt = String(standup.generatedAt || state.standupGeneratedAt || '');
    // The enabled-box list rides both the full and the incremental snapshot -- keep the last one carried, so an incremental that omits it never blanks the chips.
    if (Array.isArray(standup.machines)) state.standupMachines = standup.machines; if (standup.self) state.standupSelf = standup.self; // The same carry-over for the serving machine's own name (self: {instanceId, displayName, os}) — an incremental that omits it never blanks the self chip; same line so public/m/app.js stays under its file-size freeze
    if (standup.revision) state.standupRevision = String(standup.revision);
    state.sessionsFromCache = false;
    state.cacheBlockedByAuth = false;

    if (standup.unchanged) {
      persistSessionSnapshot();
      return false;
    }

    const mergeLocalUserRename = (incoming, existing = null) => {
      if (!incoming || typeof incoming !== 'object') return incoming;
      const local = existing || findSession(incoming.id || incoming.sessionId);
      if (!local?.userRenamed) return incoming;
      const localTitle = detailTitleText(local);
      if (!localTitle) return incoming;
      const incomingTitle = detailTitleText(incoming);
      if (incoming.userRenamed && incomingTitle && incomingTitle !== localTitle) return incoming;
      return {
        ...incoming,
        title: localTitle,
        aiTitle: localTitle,
        displayTitle: localTitle,
        titleView: CTMMobileSessionTitleView.userTitleView(localTitle),
        userRenamed: true,
      };
    };

    // The standup card is one more verdict writer; it changes status only when its verdictAt is not older.
    const mergeIncomingCard = (next, prev) => {
      const merged = mergeLocalUserRename(next, prev);
      const kept = prev ? { status: prev.status, statusReason: prev.statusReason, verdictAt: prev.verdictAt, backgroundWork: prev.backgroundWork, bgReason: prev.bgReason, wait: prev.wait } : {};
      const card = { ...merged, ...kept };
      const accepted = verdictAccepted(card, next.verdictAt);
      applyVerdictToCard(card, { status: next.status, statusReason: next.statusReason, verdictAt: next.verdictAt });
      if (accepted) {
        card.backgroundWork = next.backgroundWork ?? null;
        card.bgReason = String(next.statusReason || '');
        if ('wait' in next) card.wait = next.wait && typeof next.wait === 'object' ? next.wait : null;
      }
      return card;
    };

    if (standup.incremental && Array.isArray(standup.sessionOrder) && Array.isArray(standup.sessions)) {
      const byId = new Map(state.sessions.map((session) => [String(session.id || ''), session]).filter(([id]) => id));
      for (const id of standup.removedSessionIds || []) byId.delete(String(id));
      for (const session of standup.sessions) {
        const id = String(session?.id || '');
        if (id) {
          const existing = byId.get(id);
          byId.set(id, mergeIncomingCard(session, existing));
        }
      }
      state.sessions = standup.sessionOrder.map((id) => byId.get(String(id))).filter(Boolean);
      state.lanes = Array.isArray(standup.lanes) ? standup.lanes : state.lanes;
      persistSessionSnapshot();
      return true;
    }

    state.sessions = Array.isArray(standup.sessions)
      ? standup.sessions.map((session) => {
        const existing = findSession(session?.id || session?.sessionId);
        return mergeIncomingCard(session, existing);
      })
      : [];
    state.lanes = Array.isArray(standup.lanes) ? standup.lanes : [];
    persistSessionSnapshot();
    return true;
  }

  function findSessionIndex(id) {
    if (!id) return -1;
    return state.sessions.findIndex((item) => item.id === id || item.sessionId === id);
  }

  function findSession(id) {
    const idx = findSessionIndex(id);
    return idx >= 0 ? state.sessions[idx] : null;
  }

  function findSearchSession(id) {
    const clean = String(id || '').trim();
    if (!clean || !Array.isArray(state.search.results)) return null;
    return state.search.results.find((item) => {
      if (!item) return false;
      if (String(item.id || '').trim() === clean) return true;
      if (String(item.sessionId || '').trim() === clean) return true;
      if (String(item.provisionalId || '').trim() === clean) return true;
      if (String(item.agentSessionId || '').trim() === clean) return true;
      if (Array.isArray(item.agentSessionIds) && item.agentSessionIds.some((agentId) => String(agentId || '').trim() === clean)) return true;
      return false;
    }) || null;
  }

  function searchSessionCard(hit, requestedId) {
    const id = String(hit?.id || hit?.sessionId || hit?.provisionalId || requestedId || '').trim();
    return {
      ...hit,
      id,
      sessionId: hit?.sessionId || id,
      ...CTMMobileSessionTitleView.searchHitFields(hit, id), // Title + its legacy mirrors, from the phone's one reader
      agent: hit?.agent || hit?.agentType || hit?.provider || 'agent',
      provider: hit?.provider || hit?.modelProvider || '',
      status: hit?.status || 'idle',
      actionLabel: hit?.actionLabel || 'Open',
      goal: hit?.goal || hit?.firstMessage || hit?._matchSnippet || 'Found in session search.',
      evidence: Array.isArray(hit?.evidence) && hit.evidence.length
        ? hit.evidence
        : [hit?._matchField ? `${hit._matchField} match` : 'search match'],
      lastActivity: hit?.lastActivity || hit?.modifiedAt || hit?.timestamp || Date.now(),
      _fromSearchResult: true,
    };
  }

  function placeholderSession(id) {
    return {
      id,
      title: 'Loading session...',
      agent: 'agent',
      provider: '',
      status: 'idle',
      actionLabel: 'Open',
      goal: 'Loading session context from the computer running CTM.',
      evidence: ['loading'],
      capabilities: {
        terminalControl: true,
        terminalInput: true,
        canSendEscape: true,
      },
      lastActivity: Date.now(),
      _placeholder: true,
    };
  }

  function ensureSessionCard(id) {
    const existing = findSession(id);
    if (existing) return existing;
    const searchHit = findSearchSession(id);
    const card = searchHit ? searchSessionCard(searchHit, id) : placeholderSession(id);
    state.sessions.unshift(card);
    return card;
  }

  // The verdict pill, desktop label map (SessionPhase.renderFromRow, all seven statuses). Row chip and detail header share it.
  function verdictPillForCard(card) {
    const wire = String(card?.status || '').toLowerCase();
    const known = /^(running|waiting_input|waiting|needs_you|stalled|idle|unknown|resuming|exited)$/.test(wire);
    if (!known || typeof SessionPhase === 'undefined') return null;
    const r = SessionPhase.renderFromRow({ status: wire, statusReason: card?.statusReason }, Date.now(), { lastStatusFrameAt: state.lastStatusFrameAt });
    return { text: BackgroundWork.chipText(card, r), cls: r.cls };
  }

  function verdictChipForCard(card) {
    const pill = verdictPillForCard(card);
    return pill ? `<span class="state-chip verdict ${esc(pill.cls)}">${esc(pill.text)}</span>` : '';
  }

  function detailTitleText(card) { return CTMMobileSessionTitleView.detailHeaderTitle(card); } // The detail header renders the card's titleView through the phone's one reader.

  function detailTitleInput() {
    return $('detail-title')?.querySelector?.('.detail-title-input') || null;
  }

  function setDetailTitleDisplay(cardOrTitle) {
    const titleEl = $('detail-title');
    if (!titleEl) return;
    const { title, sourceLabel } = CTMMobileSessionTitleView.detailHeader(cardOrTitle); // The phone's one reader names the header AND what named it (the tooltip / aria-description source label).
    titleEl.classList.remove('editing', 'saving');
    titleEl.textContent = title;
    titleEl.tabIndex = state.activeSession && !state.activeSession._placeholder ? 0 : -1;
    titleEl.setAttribute('role', 'button');
    titleEl.setAttribute('aria-label', `${title}. Double tap to rename.`);
    titleEl.setAttribute('title', sourceLabel ? `Double tap or double click to rename · ${sourceLabel}` : 'Double tap or double click to rename');
    titleEl.setAttribute('aria-description', sourceLabel);
  }

  function applySessionTitleLocally(sessionId, title) {
    const clean = String(title || '').trim();
    if (!sessionId || !clean) return false;
    const view = CTMMobileSessionTitleView.userTitleView(clean); // The local rename is kept but carried on titleView (source 'user', rank 50) for every cached copy — row, active card and search hit
    let changed = false;
    const idx = findSessionIndex(sessionId);
    if (idx >= 0) {
      state.sessions[idx] = {
        ...state.sessions[idx],
        title: clean,
        aiTitle: clean,
        displayTitle: clean,
        titleView: view,
        userRenamed: true,
      };
      changed = true;
    }
    if (state.activeSession && (state.activeSession.id === sessionId || state.activeSession.sessionId === sessionId)) {
      state.activeSession = {
        ...state.activeSession,
        title: clean,
        aiTitle: clean,
        displayTitle: clean,
        titleView: view,
        userRenamed: true,
      };
      changed = true;
    }
    if (Array.isArray(state.search.results) && state.search.results.length) {
      state.search.results = state.search.results.map((item) => {
        const id = item?.id || item?.sessionId;
        if (id !== sessionId) return item;
        changed = true;
        return {
          ...item,
          title: clean,
          aiTitle: clean,
          displayTitle: clean,
          titleView: view,
          userRenamed: true,
        };
      });
    }
    if (changed) {
      persistSessionSnapshot();
      render();
    }
    return changed;
  }

  function updateDetailChrome(rawCard) {
    if (!rawCard || !state.activeSession || state.activeSession.id !== rawCard.id) return;
    if (state.docViewer.open) return;
    const card = displayStatusCard(rawCard);
    setDetailSessionChromeVisible(true);
    if (!detailTitleInput()) setDetailTitleDisplay(card);
    const metaSource = card.project || card.cwd || ''; const metaPath = globalThis.CtmFsPath?.shortenHome(String(metaSource), globalThis.CtmFsPath?.flavorForPath(metaSource)) ?? String(metaSource); const metaAgent = card.agent || card.provider || 'agent';
    const metaEl = $('detail-meta'); if (globalThis.CTMSessionChrome) { metaEl.innerHTML = CTMSessionChrome.headerMetaHtml({ agent: metaAgent, path: metaPath }, esc); const metaToggle = $('detail-meta-toggle'); if (metaToggle) { metaToggle.title = [metaAgent, metaPath].filter(Boolean).join(' · '); CTMSessionChrome.fitHeaderMeta(metaToggle); } } else { metaEl.textContent = [metaAgent, compactPath(metaSource)].filter(Boolean).join(' · '); } // The path is cut in the MIDDLE (head ellipsizes, tail never shrinks); the full text rides the toggle's title
    const detailMachine = $('detail-machine'); if (detailMachine) { const machineChip = phoneMachineChip(rawCard); detailMachine.innerHTML = machineChip; detailMachine.hidden = !machineChip; } // box-name header tag (line-neutral): the chip '' (and hidden) on a single-box install, so the row renders byte-identically
    const statusDisplay = detailStatusDisplay(card);
    $('detail-status').textContent = statusDisplay.text;
    $('detail-status').className = statusDisplay.className;
    renderDetailAlert(card);
    renderApprovalRequestSheet();
    renderDetailControls(card);
    phoneModelSheet?.renderControl(rawCard);
    updateComposerState();
  }

  function updateSessionCard(id, patch, opts = {}) {
    const idx = findSessionIndex(id);
    if (idx < 0) {
      scheduleRefresh(300);
      return false;
    }
    const next = { ...state.sessions[idx], ...patch, _fromCachedSnapshot: false };
    state.sessions[idx] = next;
    if (state.activeSession?.id === next.id) {
      state.activeSession = next;
      updateDetailChrome(next);
    }
    if (opts.render !== false) render();
    return true;
  }

  function applyRuntimeWorkState(msg) {
    const id = String(msg?.sessionId || msg?.id || '').trim();
    const work = msg?.state || msg?.workState || null;
    if (!id || !work || typeof work !== 'object') return;
    const counts = work.counts || {};
    updateSessionCard(id, {
      runtimeWork: {
        running: Number(counts.running || 0),
        shells: Number(counts.shells || 0),
        agents: Number(counts.agents || 0),
        tools: Number(counts.tools || 0),
        skills: Number(counts.skills || 0),
        queued: Number(counts.queued || 0),
        updatedAt: work.updatedAt || Date.now(),
      },
      runtime_work: {
        running: Number(counts.running || 0),
        shells: Number(counts.shells || 0),
        agents: Number(counts.agents || 0),
        tools: Number(counts.tools || 0),
        skills: Number(counts.skills || 0),
        queued: Number(counts.queued || 0),
        updatedAt: work.updatedAt || Date.now(),
      },
    }, { render: state.activeTab === 'status' || state.activeTab === 'agents' });
  }

  function syncActiveSessionFromList() {
    if (!state.activeSession) return;
    const fresh = findSession(state.activeSession.id);
    if (!fresh) return;
    const prev = state.activeSession;
    state.activeSession = fresh;
    updateDetailChrome(fresh);
    // The card is the only source of truth for wake progress; report the transition once, after the chrome is rebuilt.
    const lifecycle = (card) => String(card?.lifecycleState || card?.lifecycle_state || '');
    const agent = detailResumeTarget(prev).agent;
    if (lifecycle(fresh) === 'waking') CTMWakeStatus.noteWakeStart(state, fresh, Date.now()); // This card is the wake the phone is watching
    if (phoneSessionIsLive(fresh)) { if (CTMWakeStatus.errorControlStatus(state.controlStatus, fresh.id)) setControlStatus('', ''); state.wake = null; } // Live ends the wake and clears any error-class line first
    if (isDeferredRestoreSession(prev) && !isDeferredRestoreSession(fresh)) {
      setControlStatus(`Ready — ${agent ? `${agent[0].toUpperCase()}${agent.slice(1)}` : 'Agent'} is live on ${computerLabel(fresh)}.`, 'ok');
    } else if (lifecycle(prev) === 'waking' && isDeferredRestoreSession(fresh) && ['deferred', 'parked'].includes(lifecycle(fresh))) {
      // The server's verdict counts only when the fresh card states a wakeFailure at or after the
      // epoch we watched; otherwise this snapshot is stale — keep the waking banner and ask for one refresh.
      if (CTMWakeStatus.wakeFailureAtOrAfter(fresh, state.wake)) { state.wake = null; setControlStatus("Couldn't wake it — try again.", 'error'); }
      else CTMWakeStatus.holdStaleWake(state, wakeControlDeps());
    }
  }

  function detailTitleEditCurrent(lease, editor) {
    return privateLeaseCurrent(lease) && !!editor && state.titleEdit.editor === editor
      && state.titleEdit.sessionId === editor.sessionId && detailTitleInput() === editor.input;
  }

  function cancelDetailTitleEdit(originalTitle, lease, editor) {
    if (!detailTitleEditCurrent(lease, editor)) return false;
    state.titleEdit.sessionId = null;
    state.titleEdit.editor = null;
    setDetailTitleDisplay(originalTitle);
    return true;
  }

  async function saveDetailTitleEdit(sessionId, title, input, originalTitle, lease, editor) {
    const isCurrent = () => detailTitleEditCurrent(lease, editor);
    if (!isCurrent()) throw privateScopeChangedError();
    const clean = String(title || '').trim().slice(0, 120);
    if (!clean || clean === originalTitle) {
      cancelDetailTitleEdit(originalTitle, lease, editor);
      return;
    }
    const titleEl = $('detail-title');
    titleEl?.classList.add('saving');
    if (isCurrent() && input) input.disabled = true;
    try {
      const response = await api('/api/sessions/rename', {
        method: 'POST',
        body: { sessionId, title: clean },
      });
      if (!isCurrent()) throw privateScopeChangedError();
      const savedTitle = String(response?.title || clean).trim() || clean;
      applySessionTitleLocally(sessionId, savedTitle);
      state.titleEdit.sessionId = null;
      state.titleEdit.editor = null;
      setDetailTitleDisplay(savedTitle);
      toast('Title saved');
    } catch (err) {
      if (!isCurrent()) throw privateScopeChangedError();
      titleEl?.classList.remove('saving');
      if (input && detailTitleInput() === input) {
        input.disabled = false;
        input.focus();
        input.select();
      }
      toast(err.message || 'Could not save title');
      throw err;
    }
  }

  function startDetailTitleEdit(event) {
    const lease = mobilePrivateLease;
    if (!privateLeaseCurrent(lease)) return;
    const card = state.activeSession;
    if (!card || !card.id || card._placeholder) return;
    const titleEl = $('detail-title');
    if (!titleEl) return;
    const existing = detailTitleInput();
    if (existing) {
      if (!privateLeaseCurrent(lease) || detailTitleInput() !== existing) return;
      existing.focus();
      existing.select();
      return;
    }
    event?.preventDefault?.();
    event?.stopPropagation?.();
    const sessionId = card.id;
    const originalTitle = detailTitleText(card);
    const editor = { lease, sessionId, input: null };
    state.titleEdit.sessionId = sessionId;
    state.titleEdit.editor = editor;
    titleEl.classList.add('editing');
    titleEl.removeAttribute('role');
    titleEl.removeAttribute('tabindex');
    titleEl.removeAttribute('aria-label');
    titleEl.removeAttribute('title');
    titleEl.textContent = '';

    const input = document.createElement('input');
    input.className = 'detail-title-input';
    input.type = 'text';
    input.value = originalTitle;
    input.maxLength = 120;
    input.autocomplete = 'off';
    input.autocorrect = 'off';
    input.autocapitalize = 'sentences';
    input.spellcheck = false;
    input.setAttribute('aria-label', 'Session title');
    titleEl.appendChild(input);
    editor.input = input;

    const isCurrent = () => detailTitleEditCurrent(lease, editor);

    let done = false;
    const finish = (mode) => {
      if (done || !isCurrent()) return;
      if (mode === 'cancel') {
        done = true;
        cancelDetailTitleEdit(originalTitle, lease, editor);
        return;
      }
      done = true;
      saveDetailTitleEdit(sessionId, input.value, input, originalTitle, lease, editor).catch(() => {
        if (isCurrent()) done = false;
      });
    };

    for (const evt of ['click', 'mousedown', 'mouseup', 'pointerdown', 'dblclick']) {
      input.addEventListener(evt, (e) => { if (isCurrent()) e.stopPropagation(); });
    }
    input.addEventListener('blur', () => { if (isCurrent()) finish('save'); });
    input.addEventListener('keydown', (e) => {
      if (!isCurrent()) return;
      e.stopPropagation();
      if (e.key === 'Enter') {
        e.preventDefault();
        finish('save');
      } else if (e.key === 'Escape') {
        e.preventDefault();
        finish('cancel');
      }
    });
    input.addEventListener('keyup', (e) => { if (isCurrent()) e.stopPropagation(); });
    input.focus();
    input.select();
  }

  function handleDetailTitlePointerUp(event) {
    const titleEl = $('detail-title');
    if (!titleEl || detailTitleInput() || event.target !== titleEl) return;
    if (event.pointerType === 'mouse') return;
    const now = Date.now();
    const x = Number(event.clientX || 0);
    const y = Number(event.clientY || 0);
    const recent = now - Number(state.titleEdit.lastTapAt || 0) < 430;
    const near = Math.abs(x - Number(state.titleEdit.lastTapX || 0)) < 28
      && Math.abs(y - Number(state.titleEdit.lastTapY || 0)) < 28;
    if (recent && near) {
      state.titleEdit.lastTapAt = 0;
      startDetailTitleEdit(event);
      return;
    }
    state.titleEdit.lastTapAt = now;
    state.titleEdit.lastTapX = x;
    state.titleEdit.lastTapY = y;
  }

  function handleDetailTitleKeydown(event) {
    if (event.key !== 'Enter' && event.key !== 'F2') return;
    event.preventDefault();
    startDetailTitleEdit(event);
  }

  // The phone's status comes from the ledger verdict only: a standup card or a session-activity heartbeat item.
  function applySessionActivity(msg) {
    state.lastStatusFrameAt = Date.now(); // every frame (keepalives included) proves the status feed is alive
    let changed = false;
    for (const item of msg.sessions || []) {
      const status = String(item?.status || item?.state || '').trim().toLowerCase();
      if (!item?.id || !status) continue;
      const card = findSession(item.id);
      if (!card) {
        scheduleRefresh(300);
        continue;
      }
      const verdictAt = Number(item.verdictAt) || Number(item.statusTimestamp) || 0;
      const accepted = verdictAccepted(card, verdictAt);
      const next = applyVerdictToCard({ ...card }, { status, statusReason: item.statusReason, verdictAt });
      const patch = { status: next.status, statusReason: next.statusReason, bucket: next.bucket };
      if (next.verdictAt) patch.verdictAt = next.verdictAt;
      if (accepted) {
        Object.assign(patch, BackgroundWork.cardPatch(item));
        if ('wait' in item) patch.wait = item.wait && typeof item.wait === 'object' ? item.wait : null;
      }
      const activityMs = observedTimeMs(item.lastActivity || item.lastAgentOutputAt || item.agentOutputAt || item.lastPtyActivity || item.lastJsonlActivity || item.outputAt || item.ts);
      if (activityMs) patch.lastActivity = activityMs;
      const outputAt = item.lastAgentOutputAt || item.agentOutputAt || item.lastPtyActivity || item.outputAt;
      if (outputAt) patch.lastAgentOutputAt = outputAt;
      if (item.waitingForInputAt) patch.waitingForInputAt = item.waitingForInputAt;
      changed = updateSessionCard(item.id, patch, { render: false }) || changed;
    }
    if (changed) render();
  }

  function scheduleRefresh(delayMs = 500) {
    const lease = mobilePrivateLease; if (!mobilePrivateReady || !privateLeaseCurrent(lease)) return;
    if (isEdgeBlockedNow()) return; if (!isForeground()) { phonePresence.deferRefresh(); return; } // While the dev-tunnels edge is 429-refusing this origin a scheduled refresh must not fetch into it (its identity verification would knock the private scope over); the edge-unblock timer owns the next attempt. Hidden never fetches
    if (state.refreshTimer) return; // One refresh is already armed — coalesce every call onto it (a trailing refresh at the REFRESH_MIN_INTERVAL_MS floor)
    const REFRESH_MIN_INTERVAL_MS = 1000; const now = Date.now();
    const delay = Math.max(Math.max(0, Number(delayMs) || 0), (Number(state.refreshFloorUntil) || 0) - now);
    const timer = setTimeout(() => {
      if (state.refreshTimer !== timer) return; state.refreshTimer = null; // a stale armed timer must never block the coalescing guard above
      if (!privateLeaseCurrent(lease)) return; state.refreshFloorUntil = Date.now() + REFRESH_MIN_INTERVAL_MS; refresh().catch(() => {});
    }, Math.max(0, delay));
    state.refreshTimer = timer;
  }

  function resetFallbackRefreshLoop() {
    clearTimeout(state.fallbackRefreshTimer);
    state.fallbackRefreshTimer = null;
    startFallbackRefreshLoop();
  }

  function startFallbackRefreshLoop() {
    const lease = mobilePrivateLease;
    if (!mobilePrivateReady || !privateLeaseCurrent(lease) || state.fallbackRefreshTimer) return;
    const delayMs = state.wsReady ? 120_000 : 30_000;
    const timer = setTimeout(async () => {
      if (!privateLeaseCurrent(lease) || state.fallbackRefreshTimer !== timer) return;
      state.fallbackRefreshTimer = null;
      // While the dev-tunnels edge is 429-blocking this origin, the fallback
      // loop must not fetch — the edge-unblock timer re-arms recovery on its own.
      if (isForeground() && !isEdgeBlockedNow()) {
        await refresh().catch(() => {});
      }
      if (privateLeaseCurrent(lease)) startFallbackRefreshLoop();
    }, delayMs);
    state.fallbackRefreshTimer = timer;
  }

  // Countdown: the banner's "Expires in N min" is only honest if it ticks. The only re-render
  // is the one text node — never a full alert rebuild, so focus is never stolen. File had no
  // existing interval updater; this is the one periodic repaint in the phone app.
  function startApprovalExpiryTicker() {
    const lease = mobilePrivateLease;
    if (!mobilePrivateReady || !privateLeaseCurrent(lease) || state.approvalExpiryTimer) return;
    const interval = setInterval(() => {
      if (!privateLeaseCurrent(lease) || state.approvalExpiryTimer !== interval) return;
      const card = state.activeSession;
      const wait = cardWait(card);
      if (!wait?.approval || !isDetailOpen()) return;
      const alert = $('detail-alert');
      if (!alert || alert.hidden) return;
      const lines = approvalBannerLines(wait);
      const node = alert.querySelector('.detail-alert-expires');
      if (node && lines.expires !== node.textContent) node.textContent = lines.expires;
    }, 60_000);
    state.approvalExpiryTimer = interval;
  }

  function applyMemdaHealth(payload) {
    const alerts = Array.isArray(payload?.alerts) ? payload.alerts : [];
    state.memda.alerts = alerts;
    state.memda.health = payload?.summary || null;
    if (!state.memda.health && alerts.length) {
      state.memda.health = {
        level: 'warning',
        title: 'Memda service alerts',
        message: 'Review current provider, integration, and skill alerts.',
        counts: { total: alerts.length },
        current_issue: null,
        disabled_skills: alerts.filter((a) => String(a?.type || '') === 'skill_disabled'),
        integration_alerts: alerts.filter((a) => /(auth|owner|reauth|slack|gws|google)/i.test(`${a?.type || ''} ${a?.service || ''} ${a?.action || ''}`)),
        provider_history: alerts.filter((a) => String(a?.service || '') === 'ai_provider'),
        system_alerts: [],
      };
    }
  }

  async function refreshMemdaHealth(options = {}) {
    const lease = mobilePrivateLease;
    if (!mobilePrivateReady || !privateLeaseCurrent(lease)) return null;
    try {
      const payload = await api('/api/memda/alerts');
      if (!privateLeaseCurrent(lease)) return null;
      applyMemdaHealth(payload);
      return payload;
    } catch (err) {
      if (!privateLeaseCurrent(lease)) return null;
      if (!options.quiet) toast(err?.message || 'Could not load Memda health.');
      return null;
    }
  }

  const privateHealthActions = window.CTMMobilePrivateHealthActions.createPrivateHealthActions({
    getState: () => state,
    captureLease: () => mobilePrivateLease,
    isCurrent: (lease) => privateLeaseCurrent(lease),
    api,
    refreshMemdaHealth,
    renderMemda,
    memdaHealthProviderLabel,
    findMemdaHealthAlert,
    memdaHealthSkillName,
    toast,
    privateScopeChangedError,
  });

  function testMemdaHealthProvider() { return privateHealthActions.testProvider(); }

  function dismissCurrentMemdaHealthAlert() { return privateHealthActions.dismissCurrentAlert(); }

  function findMemdaHealthAlert(alertId) {
    const id = String(alertId || '');
    if (!id) return null;
    const health = state.memda.health || {};
    const pools = [
      state.memda.alerts || [],
      health.current_issue ? [health.current_issue] : [],
      health.disabled_skills || [],
      health.integration_alerts || [],
      health.provider_history || [],
      health.system_alerts || [],
    ];
    for (const pool of pools) {
      const found = pool.find((item) => String(item?.id || '') === id);
      if (found) return found;
    }
    return null;
  }

  function enableMemdaHealthSkill(alertId) { return privateHealthActions.enableSkill(alertId); }

  function repairMemdaHealthAlert(alertId) { return privateHealthActions.repairAlert(alertId); }

  function handleMemdaHealthAction(action, alertId) { return privateHealthActions.handle(action, alertId); }

  // Consecutive network-level refresh failures while the device itself is online.
  // Against a devtunnels.ms origin this usually means the Mac/tunnel is down — or
  // the tunnel URL ROTATED (recreated tunnel ⇒ new hostname ⇒ this page is dead).
  let hostUnreachableStreak = 0;

  // Once-a-day nudge while the device token approaches its absolute cap — the
  // server's repairSoon hint means "still works, but re-pair before it locks out".
  function maybeWarnRepairSoon() {
    if (!state.auth?.repairSoon) return;
    let last = 0;
    try { last = Number(localStorage.getItem('ctm-repair-soon-warned-at')) || 0; } catch { /* expected: privacy mode may deny localStorage reads */ }
    if (Date.now() - last < 24 * 60 * 60 * 1000) return;
    try { localStorage.setItem('ctm-repair-soon-warned-at', String(Date.now())); } catch { /* expected: privacy mode may deny localStorage writes */ }
    toast('Pairing expires soon — re-pair this phone from Setup → Access on your computer');
  }

  async function refresh(opts = {}) {
    const lease = mobilePrivateLease; if (!mobilePrivateReady || !privateLeaseCurrent(lease)) return null;
    const isReturn = opts.returnEpoch !== undefined && opts.returnEpoch !== null, refreshJoin = state.refreshInFlight && refreshInFlightLease === lease ? window.CTMStatusFreshness.refreshJoinVerdict(refreshInFlightMeta, { returnEpoch: opts.returnEpoch, forceFull: !!opts.forceFull }) : 'run'; // A RETURN supersedes a refresh that started BEFORE its epoch (that pre-return GET carries the 30 s default deadline — it stalled +30 029 ms on one) and runs now; a return for the SAME epoch still joins, and only a non-return caller is queued behind one.
    if (refreshJoin === 'supersede') { refreshInFlightMeta.token.superseded = true; try { refreshInFlightMeta.controller?.abort(); } catch { /* expected: aborting the superseded pre-return refresh is best-effort — its token already stops it applying */ } }
    if (refreshJoin === 'join') { state.refreshQueued = true; return state.refreshInFlight; } // Trailing edge: a push mid-refresh may be newer than the GET in flight.
    if (state.refreshInFlight && refreshInFlightLease === lease && opts.forceFull) { try { await state.refreshInFlight; } catch { /* expected: force refresh follows a failed earlier refresh */ } if (!privateLeaseCurrent(lease)) return null; }
    const refreshToken = { superseded: false }, refreshController = typeof AbortController === 'function' ? new AbortController() : null, refreshSignalOptions = refreshController ? { signal: refreshController.signal } : null; // The reads below abort with the operation, so a superseding return does not wait on them
    const refreshMeta = { isReturn, epoch: opts.returnEpoch === undefined ? null : opts.returnEpoch, controller: refreshController, token: refreshToken };
    const operation = (async () => {
      try {
        if (!privateLeaseCurrent(lease)) return null;
        if (!navigator.onLine) setConnection('offline');
        else if (!state.wsReady) setConnection('stale', 'Syncing');
        const activeBefore = state.activeSession, shouldLoadMemdaHealth = state.activeTab === 'memda';
        // A return-epoch refresh gives BOTH reads the return-sized deadline and starts the standup WITH /api/auth/me instead of behind it — one RTT less per return. The result is still applied only after matchesAuth passes, and `.catch` only marks the early promise observed; the await below still sees its rejection.
        const returnEpoch = opts.returnEpoch === undefined ? null : opts.returnEpoch, epochAtStart = returnEpoch === null ? freshness.epoch : returnEpoch, returnTimeoutMs = returnEpoch === null ? 0 : window.CTMStatusFreshness.returnReadTimeoutMs(linkRtoMs());
        let standupEarly = null;
        if (returnEpoch !== null) { freshness.noteRefreshStart(returnEpoch); standupEarly = api(standupRequestPath({ forceFull: !!opts.forceFull }), { timeoutMs: returnTimeoutMs, ...refreshSignalOptions }); standupEarly.catch(/* expected: the standup is awaited again below, so this only marks the parallel promise observed — the await still sees the rejection */ () => {}); }
        const auth = await api('/api/auth/me', { ...(returnTimeoutMs ? { timeoutMs: returnTimeoutMs } : null), ...refreshSignalOptions });
        if (!privateLeaseCurrent(lease)) return null;
        if (!mobilePrivateStateRuntime.matchesAuth(auth?.auth, lease)) { invalidateMobilePrivateState(lease); return null; }
        state.auth = auth.auth || null;
        await window.CTMMobilePrincipalAccess?.observeIdentity?.(state.auth || {});
        if (!privateLeaseCurrent(lease)) return null;
        if (window.CTMMobilePrincipalAccess?.isOwnerActive?.()) Object.assign(state.push, { loaded: true, supported: false, settings: null, subscriptions: [], publicKey: '', error: 'Push notifications are unavailable for owner sign-in on mobile.' });
        if (state.originMigration?.origin && state.originMigration.origin === window.location.origin) {
          state.originMigration = null;
        }
        maybeWarnRepairSoon();
        const forceFull = !!opts.forceFull || state.cacheBlockedByAuth || !!consumeFullStandupRefreshRequest();
        const [standup, memdaHealth] = await Promise.all([standupEarly || api(standupRequestPath({ forceFull }), { ...(returnTimeoutMs ? { timeoutMs: returnTimeoutMs } : null), ...refreshSignalOptions }), shouldLoadMemdaHealth ? refreshMemdaHealth({ quiet: true }) : Promise.resolve(null), refreshPhoneHealth()]);
        if (!privateLeaseCurrent(lease)) return null;
        if (memdaHealth) applyMemdaHealth(memdaHealth);
        applyStandupSnapshot(standup);
        cancelReturnRetry(); freshness.noteApplied(epochAtStart); if (returnEpoch !== null) returnReceipt.noteApplied(state.sessions.length); // The list is current as of THIS apply, so the retry ladder stops and its attempt counter resets — and this holds for a NON-return refresh too (boot, fallback loop); an epoch that moved mid-flight (a newer return) is ignored by noteApplied; the receipt is sent on apply
        state.sessionsLoaded = true;
        const retiredWorker = !!activeBefore && findSessionIndex(activeBefore.id) < 0
          && String(activeBefore.agentRole || activeBefore.agent_role) === 'worker';
        if (activeBefore && findSessionIndex(activeBefore.id) < 0 && !retiredWorker) {
          state.sessions.unshift(activeBefore);
        }
        if (retiredWorker) {
          const parentId = activeBefore.parentAgentSessionId || activeBefore.parent_agent_session_id || '';
          closeDetail();
          if (parentId && findSessionIndex(parentId) >= 0) await openDetail(parentId);
          if (!privateLeaseCurrent(lease)) return null;
        }
        syncActiveSessionFromList();
        hostUnreachableStreak = 0;
        markHostReachable();
        if (state.auth?.authenticated && !state.wsReady && !isWsConnectingOrOpen(state.ws)) connectWs(true).catch(() => {});
        render();
        scheduleRemoteOutboxDrain(0);
      } catch (err) {
        if (!privateLeaseCurrent(lease)) return null;
        if (refreshToken.superseded) return null; // A superseded pre-return refresh must never render — the return attempt owns the pill and the list now
        const code = responseErrorCode(err?.payload, err?.code || err?.message || '');
        if (opts.returnEpoch !== undefined && opts.returnEpoch !== null) { freshness.noteFailed(opts.returnEpoch, code || 'refresh_failed'); scheduleReturnRetry(opts.returnEpoch); } // A failed RETURN refresh is retried on the bounded ladder while visible, not 30/120 s later on the untouched fallback loop
        const networkLevel = navigator.onLine && !err?.payload && !err?.status;
        hostUnreachableStreak = networkLevel ? hostUnreachableStreak + 1 : 0;
        // A 429 just recorded the dev-tunnels edge block (chip already reads
        // "Tunnel blocked") — keep it; the block owns the connection verdict until
        // its own timer clears it.
        if (!isEdgeBlockedNow()) {
          if (code === 'ip_locked') setConnection('offline', 'Locked');
          else if (isRetryableMobileAuthSignal(err)) setConnection('stale', 'Retrying');
          else if (shouldHoldMissingMobileAuth(err)) setConnection('offline', 'Sign in');
          else setConnection(navigator.onLine ? 'stale' : 'offline');
        }
        if (!state.sessions.length) {
          const movedHint = hostUnreachableStreak >= 2 && /\.devtunnels\.ms$/i.test(location.hostname)
            ? '<div class="error-state" style="margin-top:8px;">Still failing? The tunnel URL may have changed — open Setup → Access on your computer for the new link or pairing QR.</div>'
            : '';
          // The empty-list error-state carries a × keyed on the failure code.
          const errorKey = String(code || 'unreachable');
          const errorHidden = window.CtmNoticeDismiss?.isDismissed?.('error-state', errorKey) === true;
          const errorDismiss = window.CTMSessionChrome?.noticeDismissHtml?.({ id: 'error-state', key: errorKey, label: 'Unable to reach CTM', esc }) || '';
          window.CTMMobileSessionRow.writeHtmlIfChanged($('status-head'), isEdgeBlockedNow() ? renderEdgeBlockNotice() : ''); // Through the helper, so renderStatus's stored last-markup matches what is on screen
          window.CTMMobileSessionRow.writeHtmlIfChanged($('status-body'), isTransientMobileAuthError(err)
            ? renderLoadingRows(MOBILE_TRANSIENT_AUTH_EMPTY_MESSAGE)
            : (errorHidden ? '' : `<div class="error-state">${esc(err.message || 'Unable to reach CTM.')}${errorDismiss}</div>`) + movedHint);
        }
      }
    })();
    state.refreshInFlight = operation; refreshInFlightLease = lease; refreshInFlightMeta = refreshMeta;
    try { return await operation; }
    finally {
      if (state.refreshInFlight === operation) { state.refreshInFlight = null; refreshInFlightLease = null; if (refreshInFlightMeta === refreshMeta) refreshInFlightMeta = null; }
      if (state.refreshQueued) {
        state.refreshQueued = false;
        if (privateLeaseCurrent(lease)) refresh().catch(() => {});
      }
    }
  }

  async function refreshRemoteStatus() {
    const lease = mobilePrivateLease;
    if (!mobilePrivateReady || !privateLeaseCurrent(lease)) return null;
    if (state.remoteStatusPromise && remoteStatusLease === lease) return state.remoteStatusPromise;
    state.remoteStatusLoading = true;
    const promise = (async () => {
      let remote = null;
      try { remote = await api('/api/remote/status'); } catch { /* expected: remote status can be temporarily unavailable */ }
      if (!privateLeaseCurrent(lease)) return null;
      state.remote = remote && remote.ok ? remote : null;
      return state.remote;
    })();
    state.remoteStatusPromise = promise; remoteStatusLease = lease;
    try {
      return await promise;
    } finally {
      if (state.remoteStatusPromise === promise) { state.remoteStatusLoading = false; state.remoteStatusPromise = null; remoteStatusLease = null; }
    }
  }

  async function refreshPhoneHealth({ force = false } = {}) {
    const lease = mobilePrivateLease;
    if (!mobilePrivateReady || !privateLeaseCurrent(lease)) return null;
    if (!force && state.phoneHealth.fetchedAt && Date.now() - state.phoneHealth.fetchedAt < PHONE_HEALTH_TTL_MS) return state.phoneHealth.data; // 60 s TTL on the last SUCCESSFUL read; { force: true } = explicit user re-check
    try {
      const payload = await api('/api/phone/health');
      if (!privateLeaseCurrent(lease)) return null;
      state.phoneHealth.loaded = true;
      state.phoneHealth.data = payload && payload.ok ? payload : null;
      state.phoneHealth.error = payload && !payload.ok ? (payload.error || 'Phone access health unavailable.') : ''; state.phoneHealth.fetchedAt = state.phoneHealth.data ? Date.now() : 0;
      if (state.phoneHealth.data?.remote) state.remote = state.phoneHealth.data.remote;
      return state.phoneHealth.data;
    } catch (err) {
      if (!privateLeaseCurrent(lease)) return null;
      state.phoneHealth.loaded = true;
      state.phoneHealth.data = null;
      state.phoneHealth.error = err?.message || 'Phone access health unavailable.'; state.phoneHealth.fetchedAt = 0; // a failed read is never the TTL's basis
      return null;
    }
  }

  async function loadProjects() {
    const lease = mobilePrivateLease; if (!mobilePrivateReady || !privateLeaseCurrent(lease)) return;
    try { const data = await api('/api/projects'); if (privateLeaseCurrent(lease)) { state.projects = Array.isArray(data) ? data : (Array.isArray(data.projects) ? data.projects : []); state.projectsError = false; } }
    catch { if (privateLeaseCurrent(lease)) { state.projects = []; state.projectsError = true; } }
  }

  function pushSupported() {
    if (window.__CTM_MOBILE_TEST_FORCE_PUSH_SUPPORTED) return true;
    if (window.__CTM_MOBILE_TEST_FORCE_PUSH_UNSUPPORTED) return false;
    return !!('serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window);
  }

  function mobileDisplayMode() {
    if (window.matchMedia?.('(display-mode: standalone)')?.matches || window.navigator?.standalone === true) return 'standalone';
    if (window.matchMedia?.('(display-mode: minimal-ui)')?.matches) return 'minimal-ui';
    return 'browser';
  }

  function pushUnsupportedHelp() {
    if (mobileDisplayMode() !== 'standalone') return PUSH_UNSUPPORTED_HELP;
    return 'This installed app cannot access Web Push in this browser environment. Keep using direct browser access for replies.';
  }

  function pushEligibilitySummary({ isDevice, pushActive, pushError = '' } = {}) {
    return window.CTMMobilePrincipalUiPolicy.pushEligibilitySummary({
      ownerIntent: isOwnerIntent(),
      isDevice,
      pushActive,
      pushError,
      displayMode: mobileDisplayMode(),
      browserSupported: pushSupported(),
      permission: typeof Notification !== 'undefined' ? Notification.permission : 'default',
      unsupportedHelp: pushUnsupportedHelp(),
    });
  }

  function isOwnerIntent() { const shim = window.CTMMobilePrincipalAccess; return window.CTMMobilePrincipalUiPolicy.isOwnerIntent(state.auth, shim?.isOwnerActive?.(), shim?.getAccess?.()?.isOwnerActive?.()); }
  function isOwnerPresentation() { return window.CTMMobilePrincipalUiPolicy.isOwnerPresentation(state.auth, window.CTMMobilePrincipalAccess?.isOwnerActive?.() === true); }
  function isOwnerMutationBlocked() { const shim = window.CTMMobilePrincipalAccess; return window.CTMMobilePrincipalUiPolicy.isOwnerMutationBlocked(shim?.isMutationBlocked?.(), shim?.getAccess?.()?.isMutationBlocked?.()); }
  function assertPhoneFeatureAvailable(feature = 'This feature') { if (isOwnerIntent()) throw new Error(`${feature} is unavailable for Microsoft owner sign-in on mobile.`); }

  const privatePushActions = window.CTMMobilePrivatePushActions.createPrivatePushActions({
    assertPhoneFeatureAvailable,
    captureLease: () => mobilePrivateReady && privateLeaseCurrent(mobilePrivateLease) ? mobilePrivateLease : null,
    isLeaseCurrent: privateLeaseCurrent,
    privateScopeChangedError,
    pushEligibilitySummary,
    isDevice: () => !!(state.auth?.authenticated && !state.auth?.isLoopback && state.auth?.deviceId),
    pushActive: () => !!(state.push.subscriptions || []).some((sub) => !sub.disabled_at),
    pushError: () => state.push.error,
    pushSupported,
    pushUnsupportedHelp,
    getNotification: () => typeof Notification === 'undefined' ? null : Notification,
    requestNotificationPermission: () => Notification.requestPermission(),
    ensureMobileServiceWorker,
    getServiceWorker: () => 'serviceWorker' in navigator ? navigator.serviceWorker : null,
    getPushPublicKey: () => state.push.publicKey,
    b64urlToUint8Array,
    api,
    loadPushState,
    refreshPhoneHealth,
    readSettings: () => ({
      include_preview: !!$('push-preview')?.checked,
      quiet_start: $('push-quiet-start')?.value || '',
      quiet_end: $('push-quiet-end')?.value || '',
    }),
    render,
    toast,
    renderMore,
  });

  async function loadPushState() {
    const lease = mobilePrivateLease;
    if (!mobilePrivateReady || !privateLeaseCurrent(lease)) return state.push;
    state.push.supported = pushSupported();
    state.push.error = '';
    if (isOwnerIntent()) {
      Object.assign(state.push, { loaded: true, supported: false, settings: null, subscriptions: [], publicKey: '', error: 'Push notifications are unavailable for owner sign-in on mobile.' });
      return state.push;
    }
    if (!state.push.supported || !state.auth?.authenticated || state.auth?.isLoopback || !state.auth?.deviceId) {
      state.push.loaded = true;
      return state.push;
    }
    try {
      const [settings, vapid] = await Promise.all([
        api('/api/push/settings'),
        api('/api/push/vapid-public-key'),
      ]);
      if (!privateLeaseCurrent(lease)) return state.push;
      state.push.loaded = true;
      state.push.settings = settings.settings || null;
      state.push.subscriptions = settings.subscriptions || [];
      state.push.publicKey = vapid.public_key || '';
    } catch (err) {
      if (!privateLeaseCurrent(lease)) return state.push;
      state.push.loaded = true;
      state.push.error = err.message || 'Notification settings unavailable.';
    }
    return state.push;
  }

  function isForeground() {
    return !document.visibilityState || document.visibilityState === 'visible';
  }

  function canReconnectNow() {
    return navigator.onLine && isForeground();
  }

  function clearWsReconnectTimer() {
    if (!state.wsReconnectTimer) return;
    clearTimeout(state.wsReconnectTimer);
    state.wsReconnectTimer = null;
  }

  function clearWsLivenessTimers() {
    if (state.wsHeartbeatTimer) clearTimeout(state.wsHeartbeatTimer);
    if (state.wsPongTimer) clearTimeout(state.wsPongTimer);
    state.wsHeartbeatTimer = null;
    state.wsPongTimer = null;
    state.wsPendingPingNonce = '';
  }

  function wsOpenState() {
    return typeof WebSocket !== 'undefined' && typeof WebSocket.OPEN === 'number' ? WebSocket.OPEN : 1;
  }

  function isWsOpen(ws) {
    return !!ws && ws.readyState === wsOpenState();
  }

  function isWsConnectingOrOpen(ws) {
    const connecting = typeof WebSocket !== 'undefined' && typeof WebSocket.CONNECTING === 'number' ? WebSocket.CONNECTING : 0;
    return !!ws && (ws.readyState === connecting || isWsOpen(ws));
  }

  // Capped exponential backoff with full jitter, from reconnect-policy.js
  // (loaded by index.html before app.js and precached by sw.js, so it is always
  // present — no fallback path). attempt climbs on every failed reconnect and
  // resets only after a socket stayed open >= WS_OPEN_RESET_THRESHOLD_MS.
  function wsReconnectDelayMs(attempt, baseMs) {
    if (window.__CTM_MOBILE_TEST_DISABLE_WS_JITTER) {
      // Un-jittered capped exponential for specs: a max draw pins the ladder rungs.
      return window.CtmReconnectPolicy.wsReconnectDelayMs(attempt, baseMs, 60_000, () => 1);
    }
    return window.CtmReconnectPolicy.wsReconnectDelayMs(attempt, baseMs);
  }

  // Starts the 10 s "this connection was healthy" clock on WS open; the attempt
  // counter only resets while it is running, so flapping sockets keep climbing.
  function markWsOpened() {
    state.wsOpenedAt = Date.now();
    if (state.wsOpenResetTimer) clearTimeout(state.wsOpenResetTimer);
    state.wsOpenResetTimer = setTimeout(() => { /* deadline-exempt: backoff-ladder reset after 10 s of healthy socket uptime, not a recovery/activation deadline */
      state.wsOpenResetTimer = null;
      state.wsReconnectAttempt = 0;
    }, WS_OPEN_RESET_THRESHOLD_MS);
  }

  function clearWsOpenResetTimer() {
    state.wsOpenedAt = 0;
    if (!state.wsOpenResetTimer) return;
    clearTimeout(state.wsOpenResetTimer);
    state.wsOpenResetTimer = null;
  }

  // The dev-tunnels edge is refusing this origin outright (HTTP 429). While
  // blocked, nothing fetches or connects; one timer clears the block and recovers.
  function isEdgeBlockedNow() {
    return state.edgeBlockedUntil > 0 && Date.now() < state.edgeBlockedUntil;
  }

  function clearEdgeBlock() {
    state.edgeBlockedUntil = 0;
    state.edgeBlockKind = '';
    if (state.edgeBlockTimer) {
      clearTimeout(state.edgeBlockTimer);
      state.edgeBlockTimer = null;
    }
    refreshEdgeBlockNoticeDom();
  }

  function edgeBlockedNoticeText() {
    if (!state.edgeBlockedUntil) return '';
    return `Microsoft Dev Tunnels is refusing this tunnel until ${new Date(state.edgeBlockedUntil).toLocaleString()} (bandwidth/rate limit).`;
  }

  function armEdgeBlockUnblockTimer() {
    if (state.edgeBlockTimer) clearTimeout(state.edgeBlockTimer);
    const waitMs = Math.min(MAX_SET_TIMEOUT_MS, Math.max(0, state.edgeBlockedUntil - Date.now()));
    state.edgeBlockTimer = setTimeout(() => { /* deadline-exempt: wakes at the unblock instant Microsoft's 429 headers dictate, not a recovery/activation deadline */
      state.edgeBlockTimer = null;
      if (Date.now() < state.edgeBlockedUntil) {
        armEdgeBlockUnblockTimer();
        return;
      }
      clearEdgeBlock();
      recoverMobileConnection('edge-unblocked').catch((error) => {
        // REPORT: the unblock path must never wedge — recovery retries on the next
        // focus/online event, and the failure is surfaced through the client sink.
        window.ClientErrors.report('mobile-edge-unblock-recovery', error);
      });
    }, waitMs);
  }

  // Single block-apply path. Both a 429 seen by api()/fetchWsTicket() (via
  // applyEdgeBlockFromHeaders) and the SW's CTM_EDGE_BLOCKED message land here.
  function applyEdgeBlock(block) {
    const nextBlockedUntil = Math.max(state.edgeBlockedUntil, Number(block?.blocked_until_ms) || 0);
    if (nextBlockedUntil <= Date.now()) return false;
    state.edgeBlockedUntil = nextBlockedUntil;
    state.edgeBlockKind = String(block?.kind || 'unknown');
    clearWsReconnectTimer();
    armEdgeBlockUnblockTimer();
    setConnection('offline', 'Tunnel blocked');
    refreshEdgeBlockNoticeDom();
    return true;
  }

  function applyEdgeBlockFromHeaders(headersGet) {
    return applyEdgeBlock(window.CtmReconnectPolicy.edgeBlockFromHeaders(headersGet));
  }

  // Visible one-line notice in the existing connection/health area on Status.
  // renderStatus rebuilds #status-head on every render, so it includes this card in
  // the head HTML; refreshEdgeBlockNoticeDom patches the live DOM between renders.
  function renderEdgeBlockNotice() {
    if (!isEdgeBlockedNow()) return '';
    // × hidden until the block window changes (keyed by blocked_until_ms).
    const key = String(state.edgeBlockedUntil);
    if (window.CtmNoticeDismiss?.isDismissed?.('edge-blocked', key)) return '';
    const dismiss = window.CTMSessionChrome?.noticeDismissHtml?.({ id: 'edge-blocked', key, label: 'Edge blocked', esc }) || '';
    return `<div class="error-state" data-edge-blocked-notice="1" role="status">${esc(edgeBlockedNoticeText())}${dismiss}</div>`;
  }

  function refreshEdgeBlockNoticeDom() {
    const head = $('status-head');
    if (!head) return; head.__ctmLastHtml = null; // This patches #status-head outside the write-if-changed helper, so drop its stored markup -- the next renderStatus writes the head instead of trusting a string that no longer matches the DOM
    const existing = head.querySelector('[data-edge-blocked-notice]');
    if (isEdgeBlockedNow()) {
      const key = String(state.edgeBlockedUntil);
      // Keep the live node's × in step with the block window.
      if (window.CtmNoticeDismiss?.isDismissed?.('edge-blocked', key)) { if (existing) existing.remove(); return; }
      if (existing) {
        existing.textContent = edgeBlockedNoticeText();
        window.CTMSessionChrome?.mountNoticeDismiss?.(existing, { id: 'edge-blocked', key, label: 'Edge blocked', esc });
      } else {
        head.insertAdjacentHTML('afterbegin', renderEdgeBlockNotice());
      }
    } else if (existing) {
      existing.remove();
    }
  }

  function scheduleWsReconnect(reason = 'socket_closed', delayMs = 1200, climb = true) {
    if (window.__CTM_MOBILE_TEST_DISABLE_WS || !mobilePrivateReady || !privateLeaseCurrent() || !canReconnectNow()) return;
    // While the dev-tunnels edge has this origin blocked, reconnects are
    // suppressed entirely — the edge-unblock timer owns the next attempt.
    if (isEdgeBlockedNow()) return;
    clearWsReconnectTimer();
    // The delay reads the CURRENT attempt, then the counter climbs — a
    // flapping socket keeps growing the ladder, a >= 10 s-open one restarts at 0.
    const attempt = Math.max(0, Math.floor(Number(state.wsReconnectAttempt) || 0));
    const nextDelayMs = climb ? wsReconnectDelayMs(attempt, delayMs) : Math.max(0, Number(delayMs) || 0); // A 1012 restart retries at its FIXED delay (no jitter) and never climbs this ladder
    if (climb) state.wsReconnectAttempt = attempt + 1;
    // Bounded evidence trail of the ladder rungs (delay + timestamp), for specs and
    // on-device diagnosis; capped so a long-blocked phone never grows it unbounded.
    state.wsReconnectLog.push({ attempt, delayMs: nextDelayMs, at: Date.now() });
    if (state.wsReconnectLog.length > 32) state.wsReconnectLog.shift();
    state.wsReconnectTimer = setTimeout(() => {
      state.wsReconnectTimer = null;
      if (!canReconnectNow()) return;
      if (isEdgeBlockedNow()) return;
      setConnection('stale', reason === 'socket_error' ? 'Retrying' : 'Reconnecting');
      connectWs(true).catch(() => {});
    }, nextDelayMs);
  }

  function scheduleWsHeartbeat() {
    if (state.wsHeartbeatTimer) clearTimeout(state.wsHeartbeatTimer);
    if (!isForeground() || !isWsOpen(state.ws)) return;
    state.wsHeartbeatTimer = setTimeout(() => {
      state.wsHeartbeatTimer = null;
      if (wsLiveness.verdict(Date.now(), { pingSentAt: state.wsPingSentAt }) === 'dead') { failWsLiveness('pong_dead'); return; } // The ONE liveness check, riding this tick — no second interval
      sendWsPing('heartbeat');
    }, WS_HEARTBEAT_MS);
  }

  function failWsLiveness(reason = 'pong_timeout') {
    const stale = state.ws;
    clearWsLivenessTimers(); recordSocketEnd(reason === 'pong_timeout' || reason === 'pong_dead' ? 'pong_dead' : 'other', null); // Attribute the close before it happens
    if (state.ws === stale) {
      state.wsReady = false;
      setConnection(navigator.onLine ? 'stale' : 'offline', 'Reconnecting');
      try { stale?.close(); } catch { /* expected: stale sockets may already be closed */ }
      scheduleWsReconnect(reason, 500);
    }
  }

  function sendWsPing(reason = 'foreground') {
    if (!isWsOpen(state.ws)) {
      scheduleWsReconnect(reason, 500);
      return false;
    }
    const nonce = `p${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
    state.wsPendingPingNonce = nonce; state.wsPingSentAt = Date.now();
    if (state.wsPongTimer) clearTimeout(state.wsPongTimer);
    try {
      state.ws.send(JSON.stringify({ type: 'ping', nonce, reason }));
    } catch {
      failWsLiveness('ping_send_failed');
      return false;
    }
    // Deadline = the measured RTT (RFC 6298 RTO clamped to [2.5 s, 10 s]), never a fixed 2.5 s; only the foreground-resume probe still tears down (the kept iOS zombie case) — a late heartbeat pong is "slow", not dead.
    state.wsPongTimer = setTimeout(() => {
      if (state.wsPendingPingNonce === nonce) { if (reason === 'heartbeat') { setConnection('stale', 'Slow connection'); scheduleWsHeartbeat(); } else failWsLiveness('pong_timeout'); } // A late heartbeat pong is SLOW (no close) — and the SAME heartbeat tick keeps running, so it still sees 45 s of real silence
    }, wsLiveness.pongDeadlineMs());
    return true;
  }

  function handleWsPong(msg = {}) {
    if (state.wsPendingPingNonce && msg.nonce && msg.nonce !== state.wsPendingPingNonce) return;
    if (state.wsPingSentAt) wsLiveness.observePong(Date.now() - state.wsPingSentAt);
    if (state.wsPongTimer) clearTimeout(state.wsPongTimer);
    state.wsPongTimer = null;
    state.wsPendingPingNonce = ''; state.wsPingSentAt = 0;
    state.wsLastPongAt = Date.now();
    markHostReachable();
    scheduleWsHeartbeat();
  }

  async function fetchWsTicket(lease = mobilePrivateLease) {
    if (!privateLeaseCurrent(lease)) return '';
    if (window.CTMMobilePrincipalAccess?.isOwnerActive?.()) return '';
    if (!state.auth?.authenticated || state.auth?.isLoopback) return '';
    // While the dev-tunnels edge has this origin 429-blocked, ticket POSTs are
    // part of the suppression window — one request per block, recorded by api()/fetch.
    if (isEdgeBlockedNow()) return '';
    try {
      const json = await api('/api/auth/ws-ticket', { method: 'POST', body: {} });
      if (!privateLeaseCurrent(lease)) return '';
      if (!json?.ok || !json.ticket) {
        const code = responseAuthErrorCode(json, responseErrorCode(json, 'owner_auth_unavailable'));
        if (TRANSIENT_AUTH_RETRY_CODES.has(code)) throw transientAuthRetryError(503, json, code);
        // A refused ticket mint is a signal; ONE raw identity read decides.
        verifyMobileAuthIdentity({ code });
        return '';
      }
      return String(json.ticket || '');
    } catch (err) {
      if (isRetryableMobileAuthSignal(err)) throw err;
      return '';
    }
  }

  function sendActiveStreamSubscription() {
    if (!isForeground() || phonePresence.isTailPaused()) return false; // hidden/paused never resubscribes
    if (!mobilePrivateReady || !privateLeaseCurrent() || !state.activeStreamSessionId || !state.wsReady || !isWsOpen(state.ws)) return false;
    try {
      if (isMemdaSession(state.activeSession)) {
        state.ws.send(JSON.stringify({ type: 'attach', id: state.activeStreamSessionId }));
      }
      state.ws.send(JSON.stringify({
        type: 'subscribe-stream',
        sessionId: state.activeStreamSessionId,
        lastSeq: Number(state.streamSeqBySession.get(state.activeStreamSessionId) || 0) || 0,
      }));
      state.ws.send(JSON.stringify({ type: 'subscribe-terminal-tail', sessionId: state.activeStreamSessionId, ...((window.CTMPromptCard?.wantsScreen?.(state.activeStreamSessionId) || window.CTMPromptCardTriggers?.wantsScreen?.(state.activeStreamSessionId)) ? { screen: true } : {}) })); // The detail session opts into styled screens even before the card opens, so the trigger can read the frame screen verdict.
      clearActiveStreamSubscriptionRetry();
      return true;
    } catch (error) {
      window.ClientErrors.report('mobile-stream-subscribe', error, {
        sessionId: state.activeStreamSessionId,
      });
      return false;
    }
  }

  function activeStreamSubscriptionRetryDecision(facts) {
    facts = facts || {};
    const delays = Array.isArray(facts.delays) ? facts.delays : [];
    const attempt = Math.max(0, Number(facts.attempt) || 0);
    if (!facts.sessionId || facts.sessionId !== facts.activeSessionId || attempt >= delays.length) {
      return { retry: false, attempt, delayMs: 0 };
    }
    return {
      retry: true,
      attempt: attempt + 1,
      delayMs: Math.max(0, Number(delays[attempt]) || 0),
    };
  }

  function clearActiveStreamSubscriptionRetry() {
    if (state.activeStreamSubscribeRetryTimer) clearTimeout(state.activeStreamSubscribeRetryTimer);
    state.activeStreamSubscribeRetryTimer = null;
    state.activeStreamSubscribeRetryAttempt = 0;
    state.activeStreamSubscribeRetrySessionId = null;
  }

  function scheduleActiveStreamSubscriptionRetry(sessionId = state.activeStreamSessionId) {
    const lease = mobilePrivateLease;
    if (!mobilePrivateReady || !privateLeaseCurrent(lease)) return false;
    if (!isForeground() || phonePresence.isTailPaused()) return false; // same refusal, no retry ladder
    if (state.activeStreamSubscribeRetryTimer) return true;
    if (state.activeStreamSubscribeRetrySessionId !== sessionId) {
      state.activeStreamSubscribeRetrySessionId = sessionId;
      state.activeStreamSubscribeRetryAttempt = 0;
    }
    const decision = activeStreamSubscriptionRetryDecision({
      sessionId,
      activeSessionId: state.activeStreamSessionId,
      attempt: state.activeStreamSubscribeRetryAttempt,
      delays: ACTIVE_STREAM_SUBSCRIBE_RETRY_DELAYS_MS,
    });
    if (!decision.retry) {
      clearActiveStreamSubscriptionRetry();
      return false;
    }
    state.activeStreamSubscribeRetryAttempt = decision.attempt;
    const timer = setTimeout(() => {
      if (!privateLeaseCurrent(lease) || state.activeStreamSubscribeRetryTimer !== timer) return;
      state.activeStreamSubscribeRetryTimer = null;
      if (state.activeStreamSessionId !== sessionId) {
        clearActiveStreamSubscriptionRetry();
        return;
      }
      if (!sendActiveStreamSubscription()) scheduleActiveStreamSubscriptionRetry(sessionId);
    }, decision.delayMs);
    state.activeStreamSubscribeRetryTimer = timer;
    return true;
  }

  async function subscribeActiveStream(sessionId) {
    const lease = mobilePrivateLease;
    if (!mobilePrivateReady || !privateLeaseCurrent(lease)) return false;
    if (!sessionId) return false;
    if (state.activeStreamSessionId !== sessionId) clearActiveStreamSubscriptionRetry();
    state.activeStreamSessionId = sessionId;
    try {
      await connectWs();
    } catch (error) {
      window.ClientErrors.report('mobile-stream-connect', error, { sessionId });
    }
    if (!privateLeaseCurrent(lease)) return false;
    if (state.activeStreamSessionId !== sessionId) return false;
    const subscribed = sendActiveStreamSubscription();
    if (!subscribed) scheduleActiveStreamSubscriptionRetry(sessionId);
    return subscribed;
  }

  function unsubscribeActiveStream(sessionId) {
    const id = sessionId || state.activeStreamSessionId;
    if (id === state.activeStreamSessionId) clearActiveStreamSubscriptionRetry();
    if (!id || !state.wsReady || !isWsOpen(state.ws)) return;
    try { state.ws.send(JSON.stringify({ type: 'unsubscribe-stream', sessionId: id })); } catch { /* expected: unsubscribe races socket teardown */ }
    try { state.ws.send(JSON.stringify({ type: 'unsubscribe-terminal-tail', sessionId: id })); } catch { /* expected: unsubscribe races socket teardown */ }
  }

  async function recoverMobileConnection(reason = 'foreground', opts = {}) {
    const lease = mobilePrivateLease;
    // The return epoch starts BEFORE any gate — a gate may skip the fetch, never the epoch — and the receipt records this return (trigger, persisted, hidden duration).
    const returnEpoch = freshness.noteReturn(reason, { persisted: opts.persisted === true });
    cancelReturnRetry(); returnReceipt.begin(returnEpoch, reason, { persisted: opts.persisted === true, hiddenMs: state.hiddenSince ? Math.max(0, Date.now() - state.hiddenSince) : 0 }); state.hiddenSince = 0; renderStatusFreshness(); // Verdict first: "Updating…" and `is-stale` are on screen BEFORE any response
    if (!mobilePrivateReady || !privateLeaseCurrent(lease)) { returnReceipt.noteGate('not_ready'); if (!mobilePrivatePreparationInFlight) armPrivatePreparationRetry(0); return false; } // the return-with-no-lease retry stays armed for a real return (nothing in flight), but a boot/first pageshow while init()'s own preparation is still running needs no second 0 ms retry: that retry would replace mobilePrivatePreparationOperation and supersede init(), giving an extra prepare and an identity read that outlives the operation it belonged to
    if (state.foregroundRecoveryTimer) {
      clearTimeout(state.foregroundRecoveryTimer);
      state.foregroundRecoveryResolve?.(false);
      state.foregroundRecoveryResolve = null;
    }
    const delayMs = reason === 'online' ? 0 : 80;
    return new Promise((resolve) => {
      const timer = setTimeout(async () => {
        if (!privateLeaseCurrent(lease) || state.foregroundRecoveryTimer !== timer) { resolve(false); return; }
        state.foregroundRecoveryTimer = null;
        if (state.foregroundRecoveryResolve === resolve) state.foregroundRecoveryResolve = null;
        if (!navigator.onLine) {
          returnReceipt.noteGate('offline'); clearWsReconnectTimer();
          setConnection('offline');
          resolve(false);
          return;
        }
        if (!isForeground()) {
          returnReceipt.noteGate('not_foreground'); resolve(false);
          return;
        }
        // The dev-tunnels edge is refusing the whole origin — focus/online
        // recoveries must not fetch into it; the edge-unblock timer owns recovery.
        if (isEdgeBlockedNow()) {
          returnReceipt.noteGate('edge_blocked'); resolve(false);
          return;
        }
        try {
          if (isWsOpen(state.ws)) sendWsPing(reason);
          await refresh({ returnEpoch });
          if (!privateLeaseCurrent(lease)) { resolve(false); return; }
          if (state.auth?.authenticated && !isWsOpen(state.ws)) await connectWs(true);
        } finally {
          resolve(privateLeaseCurrent(lease));
        }
      }, delayMs);
      state.foregroundRecoveryResolve = resolve; state.foregroundRecoveryTimer = timer;
    });
  }

  function connectWs(force = false) {
    const lease = mobilePrivateLease;
    if (!mobilePrivateReady || !privateLeaseCurrent(lease)) return Promise.resolve(null);
    if (mobileOwnerConnectPromise && mobileOwnerConnectLease === lease) return mobileOwnerConnectPromise;
    const pending = connectWsAttempt(force, lease);
    mobileOwnerConnectPromise = pending; mobileOwnerConnectLease = lease;
    return pending.finally(() => {
      if (mobileOwnerConnectPromise === pending && mobileOwnerConnectLease === lease) {
        mobileOwnerConnectPromise = null; mobileOwnerConnectLease = null;
      }
    });
  }

  async function connectWsAttempt(force = false, lease) {
    if (!mobilePrivateReady || !privateLeaseCurrent(lease)) return null;
    if (window.__CTM_MOBILE_TEST_DISABLE_WS) return Promise.resolve(null);
    // While the dev-tunnels edge has this origin 429-blocked, no WS upgrade is
    // attempted — every upgrade request would just draw another edge 429.
    if (isEdgeBlockedNow()) return null;
    const principalAccess = window.CTMMobilePrincipalAccess;
    if (!principalAccess?.prepareSocket) { if (state.auth?.source === 'microsoft-owner-session') mobileOwnerRetryableFailure({ code: 'owner_auth_unavailable' }); return null; }
    let prepared;
    try {
      prepared = await principalAccess.prepareSocket();
      if (!privateLeaseCurrent(lease)) return null;
    } catch (err) {
      if (!privateLeaseCurrent(lease)) return null;
      if (isRetryableMobileAuthSignal(err)) scheduleWsReconnect('socket_error', 2200);
      return null;
    }
    if (!privateLeaseCurrent(lease)) return null;
    if (prepared?.auth && !state.auth && mobilePrivateStateRuntime.matchesAuth(prepared.auth, lease)) state.auth = prepared.auth;
    if (prepared.socketMode === 'none') return null;
    if (!force && isWsConnectingOrOpen(state.ws)) return state.ws;
    clearWsReconnectTimer();
    if (state.ws) {
      const previous = state.ws;
      state.ws = null; recordSocketEnd('replaced', null);
      try { previous.close(); } catch { /* expected: replaced sockets may already be closed */ }
    }
    const scheme = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const target = new URL(`${scheme}//${location.host}/?caps=sessions-poke`); // This page pulls its own list, so it asks for the ~25 B `sessions-changed` poke instead of the ~186 KB catalog it discards; an old server keeps sending `sessions` (accepted below)
    let ticket = '';
    let ownerSocket = null;
    try {
      if (prepared.socketMode === 'owner') {
        ownerSocket = await principalAccess.openWebSocket({ caps: ['sessions-poke'] });
        if (!privateLeaseCurrent(lease)) { try { ownerSocket?.close?.(); } catch { /* expected: stale owner socket may already be closed */ } return null; }
        if (!ownerSocket) return null;
      } else if (prepared.socketMode === 'ticket') {
        ticket = await fetchWsTicket(lease);
        if (!privateLeaseCurrent(lease)) return null;
        if (!ticket) return null;
      }
      if (!privateLeaseCurrent(lease)) { try { ownerSocket?.close?.(); } catch { /* expected: stale owner socket may already be closed */ } return null; }
    } catch (err) {
      if (!privateLeaseCurrent(lease)) { try { ownerSocket?.close?.(); } catch { /* expected: stale owner socket may already be closed */ } return null; }
      const owner = principalAccess.isOwnerActive?.();
      const retryable = isRetryableMobileAuthSignal(err);
      if (owner) { if (principalAccess.handleAuthFailure({ status: err?.status, code: err?.code || err?.message })?.retry) scheduleWsReconnect('socket_error', 2200); return null; }
      if (retryable) { holdTransientMobileAuth(err); scheduleWsReconnect('socket_error', 2200); return null; }
      throw err;
    }
    // The ticket POST itself may have just recorded the edge block (429) —
    // never open a socket against an origin the edge is refusing outright.
    if (isEdgeBlockedNow()) return Promise.resolve(null);
    const protocols = ticket ? ['ctm-ws-ticket', `ctm-ticket.${ticket}`] : undefined;
    const ws = ownerSocket || (protocols ? new WebSocket(target.toString(), protocols) : new WebSocket(target.toString()));
    if (!privateLeaseCurrent(lease)) { try { ws.close(); } catch { /* expected: stale socket may already be closed */ } return null; }
    state.ws = ws;
    state.wsReady = false;
    clearWsLivenessTimers();
    return new Promise((resolve) => {
      let resolved = false;
      const done = (value = ws) => {
        if (resolved) return;
        resolved = true;
        resolve(value);
      };
      ws.addEventListener('open', () => {
        if (!privateLeaseCurrent(lease) || state.ws !== ws) return;
        markWsOpened();
        markHostReachable();
        clearWsReconnectTimer();
        scheduleWsHeartbeat();
        sendWsPing('open');
        globalThis.CTMReachabilityNotice.autoRetryOnLinkBack({ state, render, retry: retryPrivateStatePreparation, refresh: () => { if (privateLeaseCurrent(lease)) refreshPhoneHealth({ force: true }).catch(() => {}); } }).catch(window.ClientErrors.tail('mobile:reachability-auto-retry')); // The link came back — re-run the button's one sequence by itself, once per paused episode and only for a transport pause (reachability-notice.js owns the decision and the guard). Same one-read rule as the tap above — `lease` is this socket's lease, so a retry that re-prepared has already forced the health read and this stays off it
      }, { once: true });
      ws.addEventListener('close', (event) => {
        done(null);
        if (!privateLeaseCurrent(lease) || state.ws !== ws) return;
        state.wsReady = false;
        clearWsLivenessTimers();
        clearWsOpenResetTimer();
        resetFallbackRefreshLoop();
        const authCode = wsAuthCloseCode(event);
        if (isMobileAuthClose(event)) { recordSocketEnd('auth', event);
          recordAuthRecovery('socket-close', { wsCode: Number(event?.code) || 0, code: authCode });
          if (window.CTMMobilePrincipalAccess?.isOwnerActive?.()) {
            const decision = window.CTMMobilePrincipalAccess.handleAuthFailure({ status: 401, code: authCode });
            if (decision?.retry) scheduleWsReconnect('socket_error', 2200);
            return;
          }
          // A 4001/4004 close is ambiguous — ONE raw identity read decides.
          setConnection('stale', 'Reconnecting');
          verifyMobileAuthIdentity({ code: authCode, wsCode: Number(event?.code) || 0 });
          return;
        }
        const closeDecision = window.CtmReconnectPolicy.wsCloseDecision(event?.code); recordSocketEnd(closeDecision.trigger, event);
        setConnection(navigator.onLine ? 'stale' : 'offline', closeDecision.label);
        scheduleWsReconnect(closeDecision.trigger, closeDecision.delayMs, closeDecision.climb);
      });
      ws.addEventListener('message', (event) => {
        let msg;
        try { msg = JSON.parse(event.data); } catch { return; }
        if (msg.type !== 'hello' || !privateLeaseCurrent(lease) || state.ws !== ws || state.wsReady) return;
        if (!mobilePrivateStateRuntime.matchesInstance(msg?.instance?.instanceId, lease)) { recordSocketEnd('instance', null); try { ws.close(); } catch { /* expected: identity mismatch closes this socket */ } if (window.CTMPhoneInstanceChange?.handleInstanceMismatch?.({ instanceId: msg?.instance?.instanceId, lease, deps: { runtime: mobilePrivateStateRuntime, state, invalidate: invalidateMobilePrivateState, retryPreparation: retryPrivateStatePreparation, scheduleReconnect: scheduleWsReconnect, repaint: () => { renderStatus(); if (state.activeTab === 'more') renderMore(); } } }) !== true) invalidateMobilePrivateState(lease); done(); return; }
        const appVersion = msg.appVersion && typeof msg.appVersion === 'object' ? msg.appVersion : {};
        const compatible = Number(msg.terminalProtocol || appVersion.terminalProtocol || 0) === TERMINAL_PROTOCOL_EPOCH
          && !!appVersion.assetEpoch;
        if (compatible) mobileRecoveryTrace.noteAuthenticatedInstance(msg.instance.instanceId, state.auth?.source);
        if (!compatible) {
          requestInstalledUpdateReload({ server: appVersion, reason: 'terminal-protocol-incompatible', source: 'terminal-protocol' });
          done();
          return;
        }
        ws.send(JSON.stringify({
          type: 'client-info',
          loadedVersion: String(appVersion.version || ''),
          loadedAsset: String(appVersion.assets?.mobile || MOBILE_ASSET_VERSION),
          assetEpoch: String(appVersion.assetEpoch || ''),
          terminalProtocol: TERMINAL_PROTOCOL_EPOCH,
          surface: 'mobile',
        }));
        state.wsReady = true; { const pending = socketLedger.takePending(); if (pending.length) ws.send(JSON.stringify({ type: socketLedger.reportType, entries: pending })); } // The unsent socket-end entries go ONCE, right after `hello` (evidence for the connection that just ended)
        if (!sendActiveStreamSubscription()) scheduleActiveStreamSubscriptionRetry(state.activeStreamSessionId);
        scheduleRemoteOutboxDrain(0);
        resetFallbackRefreshLoop();
        // On reconnect, reconcile changes made while the socket was down: ask for a delta (`since=`) and let the server decide, forcing a full list only after a measured gap >= MOBILE_SESSION_CACHE_FRESH_AGE_MS; never from a hidden page.
        const mode = window.CtmReconnectPolicy.reconnectReconcileMode({ downSince: state.wsDownSince, now: Date.now(), longGapMs: MOBILE_SESSION_CACHE_FRESH_AGE_MS }); state.wsDownSince = 0; if (state.sessionsLoaded) { if (isForeground()) refresh({ forceFull: mode === 'full' }).catch(() => {}); else phonePresence.deferRefresh(); }
        done();
      });
      ws.addEventListener('message', (event) => { if (privateLeaseCurrent(lease) && state.ws === ws) onWsMessage(event); });
      ws.addEventListener('error', () => {
        if (!privateLeaseCurrent(lease) || state.ws !== ws) return;
        state.wsReady = false;
        clearWsLivenessTimers(); recordSocketEnd('socket_error', null); // The error path is a socket end too
        setConnection('stale');
        resetFallbackRefreshLoop();
        scheduleWsReconnect('socket_error', 1800);
        done();
      }, { once: true });
      setTimeout(done, 1800);
    });
  }

  function onWsMessage(event) {
    let msg = null; wsLiveness.observeInbound(Date.now()); // ANY inbound frame proves the socket alive
    try { msg = JSON.parse(event.data); } catch { return; }
    try {
      dispatchMobileWsMessage(msg);
    } catch (error) {
      console.error(`[mobile-ws] handler for message type "${msg && msg.type}" threw:`, error);
      window.ClientErrors.report('mobile-ws-dispatch', error, {
        type: msg && msg.type,
      });
    }
  }

  // Phone = desktop parity: the desktop
  // shows a MACHINE-scoped failure frame verbatim in a toast (public/index.html:4471-4481), while
  // this dispatcher used to drop every 'error' frame, so a hub refusal (machine_agent_signed_out,
  // machine_unreachable, …) was invisible on the phone. Only machine failures are shown, through
  // the app's existing toast helper (:13662); every other error frame keeps today's behaviour.
  function showMobileMachineError(msg) {
    const code = String((msg && msg.code) || '');
    if (!/^machine_/.test(code) && !(msg && msg.machine)) return false;
    toast(String((msg && (msg.message || msg.error)) || code || 'Machine error'));
    return true;
  }

  function dispatchMobileWsMessage(msg) {
    // An adopted host died with sessions still attached — the phone shows the SAME notice and the
    // SAME Resume button as the desktop banner (PHONE = DESKTOP parity).
    if (msg.type === 'host-dead') { applyHostDead(msg); return; }
    if (msg.type === 'error') {
      // A machine create refused at the hub names the box and the page that fixes it; show it and
      // stop. 'hello'/'pong'/… are unaffected, and no other frame type is touched.
      showMobileMachineError(msg);
      return;
    }
    if (msg.type === 'hello') {
      handleServerHello(msg);
      return;
    }
    if (msg.type === 'pong') {
      handleWsPong(msg);
      return;
    }
    if (msg.type === 'server-restarting') {
      state.restart = {
        status: 'restarting',
        activeSessions: 0,
        message: 'CTM is restarting on your computer.',
      };
      setConnection('stale', 'Restarting');
      if (state.activeTab === 'more') renderMore();
      return;
    }
    if (msg.type === 'transport-origin-rotated') {
      state.originMigration = {
        method: msg.method || 'transport',
        previous_origin: msg.previous_origin || '',
        origin: msg.origin || '',
        mobile_url: msg.mobile_url || '',
        at: Date.now(),
      };
      toast('CTM phone URL changed. Re-pair this phone from the new URL.', 'error');
      renderStatus();
      if (state.activeTab === 'more') renderMore();
      return;
    }
    if (msg.type === 'auth-error') {
      toast(`Action blocked: ${msg.code || 'auth error'}`);
      const code = mobileAuthRecovery.getPolicy()?.normalizeAuthCode?.(msg.code) || '';
      // The MACHINE code/status decides — a permission refusal keeps this principal; human
      // text never reaches this decision.
      const permission = Number(msg.status) === 403
        || mobileAuthRecovery.identityVerdict(403, { auth_error: code })?.kind === 'denied';
      if (mobileAuthRecovery.signalVerdict({ status: permission ? 403 : 401, code })?.kind === 'verify') {
        verifyMobileAuthIdentity({ code, packet: true });
      }
      return;
    }
    if (msg.type === 'approval-refinement-warning') {
      const warning = msg.warning || {};
      toast(warning.title || warning.message || 'Approval refinement warning saved on your computer.');
      return;
    }
    if (msg.type === 'attention-dismiss') {
      // Cross-client dismiss (e.g. from web): apply instantly without a full refetch.
      // Same path the phone's own dismiss uses. The data-changed push (below) still
      // arrives too and reconciles via refresh, so this is purely for instant feedback.
      if (msg.id && mergeAttentionDismissalPayload(msg.id, msg)) renderStatus();
      return;
    }
    if (msg.type === 'sessions' || msg.type === 'sessions-changed' || msg.type === 'data-changed' || msg.type === 'owner-asks-merged') { // The hub's merged owner-ask push (lib/owner-asks-hub.js `_publish` -> broadcastToBrowsers) IS a change the phone's inbox must re-read; the desktop already routes it (public/js/ws/live-dispatch.js). Without it a LIVE arrival has no push path on the phone and waits for an incidental sessions frame that may never come (measured: 5/5 live arrivals missed). Appended to the existing condition, net 0
      if (msg.type === 'data-changed' && ['models', 'model-registry', 'providers'].includes(msg.resource)) phoneModelPicker?.invalidateCatalog?.(); // As desktop onDataChanged
      // A queue-draft echo reloads the open idle builder's draft (reloadIfIdle guards
      // mid-operation panes); scheduleRefresh below is unchanged.
      if (msg.type === 'data-changed' && msg.resource === 'queue-draft' && msg.id) {
        privateQueueActions.reloadIfIdle(msg.id).catch(window.ClientErrors.tail('mobile:queue-draft-load'));
      } else if (msg.type === 'data-changed' && msg.resource === 'review-projects') return window.CTMMoreReview?.onReviewProjectsChanged(String(msg.id || '')); // The open Review browse reloads itself for ITS machine; no generic refresh
      scheduleRefresh(350); globalThis.CtmPhoneOwnerAsks?.refresh?.(); // A sessions poke re-reads the owner-ask set too (appended, net 0; globalThis, not window — this handler is sliced out and run in a bare realm by tests/mobile-sessions-poke.test.js)
      return;
    }
    // Delivery transitions (server.js broadcastQueueState) were dropped on the phone.
    if (msg.type === 'queue-state' && msg.sessionId) privateQueueActions.reloadIfIdle(msg.sessionId).catch(window.ClientErrors.tail('mobile:queue-draft-load'));
    if (msg.type === 'session-activity') { applySessionActivity(msg); return; }
    if (msg.type === 'tunnel-economy') { phonePresence.handleTunnelEconomy(msg); return; } // The lane governor's economy notice drives the passive #detail-tunnel-economy chip
    if (msg.type === 'session.status') {
      if (state.activeSession && (msg.ctmSessionId === state.activeSession.id || msg.sessionId === state.activeSession.id)) {
        scheduleDetailMessageRefresh('status');
      }
      return;
    }
    if (msg.type === 'work-state') {
      applyRuntimeWorkState(msg);
      return;
    }
    if (msg.type === 'lead-model-request') {
      phoneModelPicker?.handleRequestFrame(msg);
      return;
    }
    if (msg.type === 'delegate-pref-changed') {
      phoneModelPicker?.delegatePrefsChanged();
      return;
    }
    // A box session's gated op was refused, or its ask was answered. The
    // phone shows the same banner the desktop shows (phone = desktop parity), in the session detail.
    if (msg.type === 'hub-bridge-pending' || msg.type === 'hub-bridge-pending-cleared') {
      phoneAccessOnFrame(msg);
      return;
    }
    if (msg.type === 'remote-submission-status') {
      applyRemoteSubmissionStatus(msg);
      return;
    }
    if (msg.type === 'stream-resync' && state.activeSession && msg.ctmSessionId === state.activeSession.id) {
      scheduleDetailMessageRefresh('stream-resync', 0);
      return;
    }
    if (/^memda-/.test(msg.type || '') && state.activeSession && msg.id === state.activeSession.id) {
      handleMemdaSessionMessage(msg);
      return;
    }
    if (msg.type === 'stream-event' && state.activeSession && msg.ctmSessionId === state.activeSession.id) {
      if (Number(msg.seq || 0) > 0) state.streamSeqBySession.set(msg.ctmSessionId, Number(msg.seq));
      appendStreamEvent(msg);
      scheduleDetailMessageRefresh('stream-event');
      return;
    }
    if (msg.type === 'stream-init' && state.activeSession && msg.ctmSessionId === state.activeSession.id) {
      let changed = false;
      for (const evt of msg.events || []) {
        if (Number(evt.seq || 0) > 0) {
          state.streamSeqBySession.set(msg.ctmSessionId, Math.max(Number(state.streamSeqBySession.get(msg.ctmSessionId) || 0), Number(evt.seq)));
        }
        changed = absorbTimelineMessage({ ...evt, ctmSessionId: msg.ctmSessionId }, { deferSort: true }) || changed;
      }
      if (changed) {
        sortAndReindexTimelineMessages();
        renderUnifiedTimeline();
      }
      scheduleDetailMessageRefresh(msg.gap === 'gap_too_large' ? 'stream-gap' : 'stream-init', msg.gap === 'gap_too_large' ? 0 : undefined);
      return;
    }
    if (msg.type === 'terminal-tail' && state.activeSession && msg.id === state.activeSession.id) {
      // The tail's PTY width, which public/m/live-tail-copy.js
      // reads to rejoin wrapped rows (edge = cols - 1). Only the ACTIVE session's frames reach here, so a background
      // session's frame can never overwrite it; a frame with no `cols` clears it and the native copy is left alone.
      window.CTMLiveTailCols = Number(msg.cols) > 0 ? Math.floor(Number(msg.cols)) : 0;
      updateLiveTail(msg); window.CTMPromptCard?.onTailFrame?.(msg); window.CTMPromptCardTriggers?.onTailFrame?.(msg); // Feed the prompt card opt-in screen pane (a no-op unless it is open on this session). The trigger machine sees the same frame screen verdict.
      // Terminal output heard from a remote box
      // answers that box's pending wait — the phone's own output stamp (the desktop twin is runtime-16.js:1058).
      globalThis.CTMRelayLinkStatus?.noteHeard?.(phoneMachineFacts(state.activeSession).machine);
      scheduleDetailMessageRefresh('terminal-tail', msg.reason === 'init' ? 1200 : 700);
      return;
    }
    if (msg.type === 'terminal-tail-error' && state.activeSession && msg.id === state.activeSession.id) {
      setComposerStatus(msg.message || 'Live updates are unavailable.', 'error');
    }
    // The hub's relay link
    // state for a MIRRORED session, shown as one line in #composer-status. The module owns the two
    // sentences, the local seconds tick and the privacy rule (it never reads the frame's held/refused
    // text); globalThis is used so a bare test realm without `window` is unaffected.
    if (msg.type === 'relay-link-state') {
      globalThis.CTMRelayLinkStatus?.handleRelayLinkState?.(msg);
      return;
    }
  }

  async function sendWs(payload) {
    const lease = mobilePrivateLease;
    if (!privateLeaseCurrent(lease)) throw privateScopeChangedError();
    const serialized = JSON.stringify(payload);
    if (!privateLeaseCurrent(lease)) throw privateScopeChangedError();
    const candidate = await connectWs();
    if (!privateLeaseCurrent(lease)) throw privateScopeChangedError();
    if (!candidate || state.ws !== candidate || !state.wsReady || !isWsOpen(candidate)) {
      throw new Error('CTM unreachable');
    }
    candidate.send(serialized);
  }

  function remoteMessageId() {
    return window.CTMMobileCommandOutcomePolicy.createId();
  }

  function remoteOutboxRetryDelayMs(attempts) {
    const override = Array.isArray(window.__CTM_MOBILE_TEST_REMOTE_OUTBOX_RETRY_DELAYS_MS)
      ? window.__CTM_MOBILE_TEST_REMOTE_OUTBOX_RETRY_DELAYS_MS
      : null;
    const table = override && override.length ? override : REMOTE_OUTBOX_RETRY_DELAYS_MS;
    const index = Math.max(0, Math.min(table.length - 1, Number(attempts || 1) - 1));
    return Math.max(0, Number(table[index]) || 0);
  }

  function normalizeRemoteOutboxEntry(raw) {
    const lease = mobilePrivateLease;
    const entry = window.CTMMobileCommandOutcomePolicy.normalizeEntry(raw, {
      types: REMOTE_OUTBOX_TYPES, messageTypes: REMOTE_OUTBOX_MESSAGE_TYPES, providerKey,
      privateContinuityKey: privateLeaseCurrent(lease) ? mobilePrivateStateRuntime.continuityKey(lease) : '',
    }); return (window.CTMPhonePrompt?.restoreScreenInputEntry(entry, raw)) ?? entry; // The shared outbox strips an unknown type's body, so a screen envelope's own fields are restored here.
  }

  function loadRemoteOutbox() {
    const captured = capturedPrivateStorage();
    if (!captured) return false;
    let parsed = [];
    try {
      parsed = JSON.parse(captured.storage.getItem(REMOTE_OUTBOX_STORAGE_KEY) || '[]');
    } catch {
      parsed = [];
    }
    if (!privateLeaseCurrent(captured.lease)) return false;
    state.remoteOutbox = (Array.isArray(parsed) ? parsed : [])
      .map(normalizeRemoteOutboxEntry)
      .filter(Boolean);
    persistRemoteOutbox();
    return privateLeaseCurrent(captured.lease);
  }

  function mergeRemoteOutboxEntries(primary, secondary) {
    return window.CTMMobileCommandOutcomePolicy.mergeEntries(primary, secondary, normalizeRemoteOutboxEntry);
  }

  function scheduleRemoteOutboxIndexedDbPersist() {
    clearTimeout(state.remoteOutboxStorage.persistTimer); state.remoteOutboxStorage.persistTimer = null;
    const lease = mobilePrivateLease, persistence = remoteOutboxPersistence;
    if (!persistence || !privateLeaseCurrent(lease)) return;
    if (pendingDurableOutboxWrites.size) { remoteOutboxMirrorDeferred = true; return; }
    if (state.remoteOutboxStorage.indexedDbAvailable === false) return;
    state.remoteOutboxStorage.persistTimer = setTimeout(() => {
      if (!privateLeaseCurrent(lease) || remoteOutboxPersistence !== persistence) return;
      state.remoteOutboxStorage.persistTimer = null; if (pendingDurableOutboxWrites.size) { remoteOutboxMirrorDeferred = true; return; }
      state.remoteOutboxStorage.persistInFlight = persistence.write(state.remoteOutbox)
        .then((committed) => {
          if (privateLeaseCurrent(lease) && committed === true) Object.assign(state.remoteOutboxStorage, { indexedDbAvailable: true, lastPersistError: '' });
        })
        .catch((err) => {
          if (!privateLeaseCurrent(lease)) return;
          state.remoteOutboxStorage.indexedDbAvailable = false;
          state.remoteOutboxStorage.lastPersistError = err?.message || 'IndexedDB queue persist failed';
        })
        .finally(() => {
          if (!privateLeaseCurrent(lease)) return;
          state.remoteOutboxStorage.persistInFlight = null;
          if (state.activeTab === 'more') renderMore();
        });
    }, 0);
  }

  // Plain window.localStorage, or null when the context blocks it (private mode throws on the getter
  // itself). The outward mirror of the queue is the only thing in this file that uses plain storage.
  function phonePlainStorage() {
    try {
      return window.localStorage || null;
    } catch (error) {
      return null; // expected: a blocked/opaque context throws on the localStorage getter itself
    }
  }

  // Boot seam: public/m/pool-failover.js probes the other members before this app has a private
  // lease, and cannot read the outbox (which is leased). So every persist and every clear mirrors ONLY
  // the queue's presence into `ctm.pool.outboxPending` — '1' or absent, never an entry, an id or a
  // count — and attemptPhonePoolFailover() reads it back through the shared module.
  function syncPoolOutboxPendingMarker() {
    const failover = window.CtmPoolFailover;
    if (!failover?.writeOutboxPendingMarker) return false;
    return failover.writeOutboxPendingMarker(phonePlainStorage(), state.remoteOutbox.length > 0);
  }

  function persistRemoteOutbox(options = {}) {
    syncPoolOutboxPendingMarker();
    const captured = capturedPrivateStorage(options.lease || mobilePrivateLease);
    if (!captured || !remoteOutboxPersistence) return false;
    if (pendingDurableOutboxWrites.size && options.includePending !== true) {
      remoteOutboxMirrorDeferred = true; clearTimeout(state.remoteOutboxStorage.persistTimer);
      state.remoteOutboxStorage.persistTimer = null; return false;
    }
    let localOk = true;
    try {
      captured.storage.setItem(REMOTE_OUTBOX_STORAGE_KEY, JSON.stringify(state.remoteOutbox));
    } catch {
      localOk = false;
      state.remoteOutboxStorage.lastPersistError = 'Local queue mirror is full.';
    }
    if (!privateLeaseCurrent(captured.lease)) return false;
    scheduleRemoteOutboxIndexedDbPersist(); return localOk;
  }

  async function acceptRemoteOutboxEntryDurably(entry, lease = mobilePrivateLease) {
    const persistence = remoteOutboxPersistence;
    if (!privateLeaseCurrent(lease) || !persistence) throw privateScopeChangedError();
    if (!entry || state.remoteOutbox.find((item) => item === entry) !== entry) throw new Error('Could not queue this phone action. Try again.');
    const id = entry.id, command = entry.command;
    pendingDurableOutboxWrites.set(id, lease);
    const localOk = persistRemoteOutbox({ includePending: true, lease });
    try {
      if (!localOk) {
        const committed = await persistence.write(state.remoteOutbox);
        if (!privateLeaseCurrent(lease) || persistence !== remoteOutboxPersistence) throw privateScopeChangedError();
        if (committed === true) Object.assign(state.remoteOutboxStorage, { indexedDbAvailable: true, lastPersistError: '' });
        if (!committed || state.remoteOutbox.find((item) => item === entry) !== entry || !window.CTMMobileCommandOutcomePolicy.same(entry.command, command)) {
          throw new Error('Could not save this phone action. Your draft is still here.');
        }
      }
      return entry;
    } catch (err) {
      if (privateLeaseCurrent(lease)) state.remoteOutboxStorage.lastPersistError = err?.message || 'Phone queue could not be saved.'; throw err;
    }
  }

  function finishPendingDurableOutboxWrite(id, lease) {
    if (pendingDurableOutboxWrites.get(id) !== lease) return;
    pendingDurableOutboxWrites.delete(id);
    if (privateLeaseCurrent(lease) && !pendingDurableOutboxWrites.size && remoteOutboxMirrorDeferred) { remoteOutboxMirrorDeferred = false; persistRemoteOutbox({ includePending: true, lease }); }
  }

  async function hydrateRemoteOutboxFromIndexedDb() {
    const lease = mobilePrivateLease, persistence = remoteOutboxPersistence;
    if (!privateLeaseCurrent(lease) || !persistence) return false;
    try {
      const indexedEntries = await persistence.read();
      if (!privateLeaseCurrent(lease) || persistence !== remoteOutboxPersistence) return false;
      if (Array.isArray(indexedEntries)) state.remoteOutboxStorage.indexedDbAvailable = true;
      state.remoteOutboxStorage.indexedDbLoaded = true;
      const pending = state.remoteOutbox.filter((entry) => pendingDurableOutboxWrites.has(entry.id));
      const merged = mergeRemoteOutboxEntries(state.remoteOutbox, indexedEntries || []);
      pending.forEach((entry) => {
        const index = merged.findIndex((item) => item.id === entry.id);
        if (index >= 0) merged[index] = entry; else merged.push(entry);
      });
      const changed = JSON.stringify(merged) !== JSON.stringify(state.remoteOutbox);
      state.remoteOutbox = merged;
      persistRemoteOutbox();
      if (changed) {
        render();
        updateRemoteOutboxStatus();
        scheduleRemoteOutboxDrain(0);
      }
    } catch (err) {
      if (!privateLeaseCurrent(lease) || persistence !== remoteOutboxPersistence) return false;
      state.remoteOutboxStorage.indexedDbLoaded = true;
      state.remoteOutboxStorage.indexedDbAvailable = false;
      state.remoteOutboxStorage.lastPersistError = err?.message || 'IndexedDB queue unavailable';
      if (state.activeTab === 'more') renderMore();
    }
    return privateLeaseCurrent(lease);
  }

  function activeOutboxEntries() {
    const sessionId = state.activeSession?.id || '';
    return sessionId ? state.remoteOutbox.filter((entry) => entry.sessionId === sessionId) : [];
  }

  function remoteOutboxEntryIsMessage(entry) {
    return REMOTE_OUTBOX_MESSAGE_TYPES.has(String(entry?.type || ''));
  }

  function remoteOutboxEntryNoun(entry) {
    const type = String(entry?.type || '');
    if (type === 'session.select_choice') return 'terminal choice';
    if (type === 'approval.respond') return 'approval';
    if (type === 'session.cancel_stream') return 'stop request';
    if (type === 'session.submit_input') return 'terminal submit';
    return 'reply';
  }

  function remoteOutboxSummary(entries) {
    const list = Array.isArray(entries) ? entries : [];
    if (list.length === 1) return `1 ${remoteOutboxEntryNoun(list[0])}`;
    const replies = list.filter(remoteOutboxEntryIsMessage).length;
    const actions = list.length - replies;
    if (replies && actions) return `${replies} repl${replies === 1 ? 'y' : 'ies'} and ${actions} action${actions === 1 ? '' : 's'}`;
    if (actions) return `${actions} phone action${actions === 1 ? '' : 's'}`;
    return `${list.length} replies`;
  }

  function remoteOutboxQueuedStatus(entry) {
    return `Queued ${remoteOutboxEntryNoun(entry)} on phone. Sending in background...`;
  }

  function activeOutboxEntryByActionKey(actionKey) {
    const key = String(actionKey || '').trim();
    if (!key) return null;
    return activeOutboxEntries().find((entry) => String(entry.actionKey || '') === key) || null;
  }

  function remoteOutboxEntryByActionKey(actionKey) {
    const key = String(actionKey || '').trim();
    if (!key) return null;
    return state.remoteOutbox.find((entry) => String(entry.actionKey || '') === key) || null;
  }

  function approvalRecoveryCardCurrent(entry, allowCleared = false) {
    const wait = cardWait(state.activeSession), requestId = wait?.approval?.requestId;
    return entry?.type === 'approval.respond' && state.activeSession?.id === entry.sessionId && (requestId === entry.body?.approval_id || (allowCleared && !requestId && wait?.kind !== 'approval'));
  }

  function updateRemoteOutboxStatus() {
    const entries = activeOutboxEntries();
    if (!entries.length) return false;
    // The composer status belongs to ONE send — the claimed row, else the newest in-flight row; an unclaimed not_delivered row never repaints it. The error line is the CLAIMED failing row, else the NEWEST one — never an older row's stale sentence.
    const claim = state.composerClaim;
    const claimId = claim?.sessionId === (state.activeSession?.id || '') ? String(claim.entryId || '') : '';
    const line = window.CTMSendOutcome.composerLine(entries, { claimId, clientCopy: remoteOutboxClientCopy });
    if (line) {
      setComposerStatus(line.text, line.kind, null, { source: 'outbox', sendId: line.entryId });
      return true;
    }
    const scope = entries.filter((entry) => entry.id === claimId || entry.status !== 'not_delivered');
    if (!scope.length) return false;
    const sending = scope.some((entry) => entry.status === 'sending');
    const failed = scope.some((entry) => entry.id === claimId) ? (scope.find((entry) => entry.id === claimId && entry.lastError) || null) : scope.filter((entry) => entry.lastError).reduce((best, entry) => (!best || Number(entry.enqueuedAt || 0) >= Number(best.enqueuedAt || 0) ? entry : best), null); // A present claimed row speaks alone; no older row's error under it
    const count = entries.length;
    const prefix = `${remoteOutboxSummary(entries)} queued on this phone`;
    if (!navigator.onLine) {
      setComposerStatus(`${prefix}. Will send when the phone is online.`, 'error');
      return true;
    }
    if (sending) {
      setComposerStatus(`${prefix}. Sending in background...`, '');
      return true;
    }
    if (failed) {
      const delay = Math.max(0, Number(failed.nextAttemptAt || 0) - Date.now());
      const suffix = delay ? ` Retrying in ${Math.max(1, Math.ceil(delay / 1000))}s.` : ' Retrying now.';
      setComposerStatus(`${remoteSendErrorMessage({ message: failed.lastError })}${suffix}`, 'error');
      return true;
    }
    setComposerStatus(`${prefix}. Sending in background...`, '');
    return true;
  }

  function registerRemoteOutboxBackgroundSync() {
    const lease = mobilePrivateLease;
    if (!mobilePrivateReady || !privateLeaseCurrent(lease) || !state.remoteOutbox.length || !('serviceWorker' in navigator)) return;
    const now = Date.now();
    if (now - Number(state.remoteOutboxStorage.lastSyncAt || 0) < 30000) return;
    state.remoteOutboxStorage.lastSyncAt = now;
    navigator.serviceWorker.ready.then((registration) => {
      if (!privateLeaseCurrent(lease)) return null;
      if (registration?.sync?.register) return registration.sync.register('ctm-remote-outbox');
      return null;
    }).catch(() => {});
  }

  function scheduleRemoteOutboxDrain(delayMs = 0) {
    const lease = mobilePrivateLease;
    if (!mobilePrivateReady || !privateLeaseCurrent(lease)) return;
    registerRemoteOutboxBackgroundSync();
    if (state.remoteOutboxTimer) clearTimeout(state.remoteOutboxTimer);
    const timer = setTimeout(() => {
      if (!privateLeaseCurrent(lease) || state.remoteOutboxTimer !== timer) return;
      state.remoteOutboxTimer = null;
      drainRemoteOutbox().catch(() => {});
    }, Math.max(0, Number(delayMs) || 0));
    state.remoteOutboxTimer = timer;
  }

  function scheduleNextRemoteOutboxDrain() {
    if (!mobilePrivateReady || !privateLeaseCurrent()) return;
    const eligible = state.remoteOutbox.filter((entry) => !pendingManualOutboxChecks.has(entry.id)
      && !pendingDurableOutboxWrites.has(entry.id)
      && window.CTMMobileCommandOutcomePolicy.automaticRetryAllowed(entry));
    if (!eligible.length) return;
    if (!navigator.onLine) {
      updateRemoteOutboxStatus();
      return;
    }
    const now = Date.now();
    const next = Math.min(...eligible.map((entry) => Number(entry.nextAttemptAt || 0) || now));
    scheduleRemoteOutboxDrain(Math.max(0, next - now));
  }

  function enqueueRemoteAction(type, body, opts = {}) {
    const lease = mobilePrivateLease;
    if (!mobilePrivateReady || !privateLeaseCurrent(lease)
      || isOwnerIntent() && (!isOwnerPresentation() || isOwnerMutationBlocked())) throw privateScopeChangedError();
    // A TRANSIENT send never
    // enters the persisted outbox — no entry, no retry, no replay after a reconnect, no composer status.
    // The card's geometry borrow is the first caller (a borrow replayed later would resize a desktop
    // nobody is viewing from the phone); it goes straight to the relay and a failure is a diagnostic.
    if (opts.transient === true) return sendRemoteMessage(type, body);
    const continuityKey = mobilePrivateStateRuntime.continuityKey(lease);
    const entry = normalizeRemoteOutboxEntry({
      id: remoteMessageId(),
      type,
      body,
      actionKey: opts.actionKey,
      actionKind: opts.actionKind,
      text: opts.text,
      privateContinuityKey: continuityKey,
      enqueuedAt: Date.now(),
      nextAttemptAt: Date.now(),
      status: 'queued',
    });
    if (!entry) throw new Error(REMOTE_OUTBOX_MESSAGE_TYPES.has(String(type || '')) ? 'message_required' : 'action_required');
    entry.command = window.CTMMobileCommandOutcomePolicy.capture({ id: entry.id, type: entry.type, body: entry.body }).tuple;
    const capturedCommand = entry.command;
    const run = async () => {
    if (!privateLeaseCurrent(lease)
      || isOwnerIntent() && (!isOwnerPresentation() || isOwnerMutationBlocked())) throw privateScopeChangedError();
    const existing = entry.actionKey ? remoteOutboxEntryByActionKey(entry.actionKey) : null;
    if (existing) {
      if (existing.privateContinuityKey !== continuityKey) throw new Error('Not sent — nothing was typed. This saved action belongs to a different phone sign-in. Dismiss it and answer again.');
      const attempted = existing.attempts > 0 || ['sending', 'retrying', 'reconciling', 'not_delivered'].includes(existing.status);
      const samePayload = existing.command && existing.command.type === entry.type
        && window.CTMMobileCommandOutcomePolicy.same({ ...existing.command, id: entry.id }, entry);
      if (attempted && (samePayload || existing.type === 'approval.respond')) {
        setComposerStatus(window.CTMMobileCommandOutcomePolicy.outboxReviewStatus(existing) || remoteOutboxQueuedStatus(existing), 'error'); state.composerClaim = { sessionId: existing.sessionId, entryId: existing.id }; // re-tapping an already-attempted action claims that row
        return existing;
      }
      if (!attempted) {
        const updateCommand = window.CTMMobileCommandOutcomePolicy.capture({ id: existing.id, type: entry.type, body: entry.body }).tuple;
        const previous = {
          type: existing.type, body: existing.body, command: existing.command, text: existing.text,
          actionKind: existing.actionKind, attachments: existing.attachments, status: existing.status,
          lastError: existing.lastError, nextAttemptAt: existing.nextAttemptAt,
        };
        existing.type = entry.type;
        existing.body = entry.body;
        existing.command = updateCommand;
        existing.text = entry.text;
        existing.actionKind = entry.actionKind;
        existing.attachments = entry.attachments;
        existing.status = 'queued';
        existing.lastError = '';
        existing.nextAttemptAt = Date.now();
        try {
          await acceptRemoteOutboxEntryDurably(existing, lease);
          if (!privateLeaseCurrent(lease)) throw privateScopeChangedError();
          if (state.remoteOutbox.find((item) => item === existing) !== existing
            || !window.CTMMobileCommandOutcomePolicy.same(existing.command, updateCommand)) {
            throw new Error('Could not queue this phone action. Try again.');
          }
          if (typeof opts.isStatusCurrent !== 'function' || opts.isStatusCurrent()) { setComposerStatus(remoteOutboxQueuedStatus(existing), ''); state.composerClaim = { sessionId: existing.sessionId, entryId: existing.id }; } // The send claims the composer
          scheduleRemoteOutboxDrain(0);
          return existing;
        } catch (err) {
          if (state.remoteOutbox.find((item) => item === existing) === existing) Object.assign(existing, previous);
          throw err;
        } finally { finishPendingDurableOutboxWrite(existing.id, lease); }
      }
    }
    if (state.remoteOutbox.length >= REMOTE_OUTBOX_MAX_ITEMS) {
      throw new Error('Phone send queue is full. Wait for older items to deliver before sending more.');
    }
    state.remoteOutbox.push(entry);
    try {
      await acceptRemoteOutboxEntryDurably(entry, lease);
      if (!privateLeaseCurrent(lease)) throw privateScopeChangedError();
      if (state.remoteOutbox.find((item) => item === entry) !== entry
        || !window.CTMMobileCommandOutcomePolicy.same(entry.command, capturedCommand)) {
        throw new Error('Could not queue this phone action. Try again.');
      }
    } catch (err) {
      const index = state.remoteOutbox.findIndex((item) => item === entry && item.id === entry.id);
      if (index >= 0) state.remoteOutbox.splice(index, 1);
      syncPoolOutboxPendingMarker();
      throw err;
    } finally { finishPendingDurableOutboxWrite(entry.id, lease); }
    if (typeof opts.isStatusCurrent !== 'function' || opts.isStatusCurrent()) { setComposerStatus(remoteOutboxQueuedStatus(entry), ''); state.composerClaim = { sessionId: entry.sessionId, entryId: entry.id }; } // The send claims the composer
    scheduleRemoteOutboxDrain(0);
    return entry;
    };
    const result = enqueueRemoteOutboxChain.then(run, run);
    enqueueRemoteOutboxChain = result.catch(() => undefined);
    return result;
  }

  function enqueueRemoteReply(type, body) {
    return enqueueRemoteAction(type, body);
  }

  function appendQueuedUserMessage(entry) {
    if (!entry || state.activeSession?.id !== entry.sessionId) return false;
    appendStreamEvent({
      role: 'user',
      text: entry.text,
      timestamp: new Date(Number(entry.enqueuedAt || Date.now()) || Date.now()).toISOString(),
      uuid: `phone-queued-${entry.id}`,
    });
    return true;
  }

  function normalizeRemoteSubmission(raw, fallback = {}) {
    const source = raw?.submission && typeof raw.submission === 'object' ? raw.submission : raw;
    if (!source || typeof source !== 'object') return null;
    const messageId = String(source.message_id || source.messageId || source.submission_id || fallback.messageId || fallback.message_id || '').trim();
    const sessionId = String(source.session_id || source.sessionId || fallback.sessionId || fallback.session_id || state.activeSession?.id || '').trim();
    const status = String(source.status || source.submission_status || fallback.status || fallback.submission_status || '').trim();
    if (!messageId || !sessionId || !status) return null;
    const result = source.result && typeof source.result === 'object'
      ? source.result
      : (fallback.result && typeof fallback.result === 'object' ? fallback.result : {});
    return {
      messageId,
      message_id: messageId,
      sessionId,
      session_id: sessionId,
      status,
      messageType: String(source.message_type || source.messageType || fallback.messageType || fallback.message_type || ''),
      textHash: String(source.text_hash || source.textHash || fallback.textHash || fallback.text_hash || '').trim(),
      textPreview: String(source.text_preview || source.textPreview || fallback.textPreview || fallback.text_preview || '').trim(),
      result,
      createdAt: Number(source.created_at || source.createdAt || fallback.createdAt || fallback.created_at || 0) || 0,
      updatedAt: Number(source.updated_at || source.updatedAt || fallback.updatedAt || fallback.updated_at || Date.now()) || Date.now(),
      acceptedAt: Number(source.accepted_at || source.acceptedAt || fallback.acceptedAt || fallback.accepted_at || 0) || 0,
      lastError: String(source.last_error || source.lastError || fallback.lastError || fallback.last_error || ''),
    };
  }

  function remoteSubmissionStatusMessage(submission) {
    const result = submission && submission.result && typeof submission.result === 'object' ? submission.result : {};
    const resultMessage = String(result.message || submission?.lastError || '').trim();
    if (REMOTE_SUBMISSION_PENDING_STATUSES.has(submission?.status)) {
      return resultMessage || deliveryCopy('delivered_pending', deliveryTarget(submission?.sessionId));
    }
    if (REMOTE_SUBMISSION_ACCEPTED_STATUSES.has(submission?.status)) {
      // The acceptance's own sentence is server-internal — lib/submission-ack.js paints
      // "The terminal screen changed after CTM pressed Enter for this phone reply." The phone speaks
      // plainly instead: a screen_changed acceptance is simply "Sent.", and the timeline row beneath
      // narrates what the terminal does next. Only the phone's RENDERING changes; the wire copy is
      // untouched for the web root and anything else that pins it.
      if (String(result.reason || '') === 'screen_changed') return 'Sent.';
      return resultMessage || 'Agent accepted it.';
    }
    if (REMOTE_SUBMISSION_ATTENTION_STATUSES.has(submission?.status)) {
      return resultMessage || deliveryCopy('delivered_unconfirmed', deliveryTarget(submission?.sessionId));
    }
    return resultMessage || '';
  }

  function activeRemoteSubmissionEntries() {
    const sessionId = state.activeSession?.id || '';
    if (!sessionId) return [];
    return Array.from(state.remoteSubmissions.values())
      .filter((submission) => submission.sessionId === sessionId)
      .sort((a, b) => Number(a.updatedAt || 0) - Number(b.updatedAt || 0));
  }

  function remoteSubmissionDedupeKey(submission) {
    const sessionId = String(submission?.sessionId || '').trim();
    const messageType = String(submission?.messageType || '').trim();
    const textHash = String(submission?.textHash || '').trim();
    const text = normalizeHomeSearchText(submission?.textPreview || '').slice(0, 240);
    const semanticKey = textHash || text;
    return semanticKey
      ? `${sessionId}\n${messageType}\n${semanticKey}`
      : `${sessionId}\n${messageType}\n${String(submission?.messageId || '').trim()}`;
  }

  function activeUnsettledRemoteSubmissions(coveredMessages = []) {
    const entries = activeRemoteSubmissionEntries();
    const latestAcceptedByKey = new Map();
    for (const submission of entries) {
      if (!REMOTE_SUBMISSION_ACCEPTED_STATUSES.has(submission.status)) continue;
      const key = remoteSubmissionDedupeKey(submission);
      const acceptedAt = Number(submission.acceptedAt || submission.updatedAt || 0) || 0;
      latestAcceptedByKey.set(key, Math.max(latestAcceptedByKey.get(key) || 0, acceptedAt));
    }

    const groups = new Map();
    for (const submission of entries) {
      if (!REMOTE_SUBMISSION_PENDING_STATUSES.has(submission.status) &&
          !REMOTE_SUBMISSION_ATTENTION_STATUSES.has(submission.status)) {
        continue;
      }
      if (timelineMessagesCoverPhonePrompt(coveredMessages, submission.textPreview, {
        durableOnly: true,
        minTimestampMs: Number(submission.createdAt || 0) || 0,
        timestampToleranceMs: 120000,
      })) continue;
      const key = remoteSubmissionDedupeKey(submission);
      const updatedAt = Number(submission.updatedAt || 0) || 0;
      if ((latestAcceptedByKey.get(key) || 0) >= updatedAt) continue;
      const existing = groups.get(key);
      if (!existing || updatedAt >= Number(existing.updatedAt || 0)) {
        groups.set(key, {
          ...submission,
          duplicateCount: (existing?.duplicateCount || 0) + 1,
          firstDuplicateAt: existing?.firstDuplicateAt || submission.updatedAt,
        });
      } else {
        existing.duplicateCount = (existing.duplicateCount || 1) + 1;
        existing.firstDuplicateAt = Math.min(
          Number(existing.firstDuplicateAt || existing.updatedAt || updatedAt) || updatedAt,
          updatedAt,
        );
      }
    }
    return Array.from(groups.values())
      .sort((a, b) => Number(a.updatedAt || 0) - Number(b.updatedAt || 0));
  }

  function remoteSubmissionPromptEchoTimestamp(submission) {
    return Number(submission?.acceptedAt || submission?.updatedAt || 0) || Date.now();
  }

  function remoteSubmissionNeedsPromptEcho(submission, coveredMessages) {
    if (!submission || submission.sessionId !== state.activeSession?.id) return false;
    const text = String(submission.textPreview || '').trim();
    if (!text || REMOTE_SUBMISSION_DURABLE_STATUSES.has(submission.status) || !REMOTE_SUBMISSION_ACCEPTED_STATUSES.has(submission.status)) return false;
    // An echo is superseded — and never drawn — once a REAL user prompt turn (kind `user_prompt`, not a role-'user' context_note) is at/after its acceptedAt, or a newer same-session submission is durable. The turns come from the loaded window; the submissions are this session's rows, filtered to a real session. Fails open: without the module nothing is superseded.
    if (window.CTMSentEcho?.echoSuperseded?.(submission, { userPromptTurns: (coveredMessages || []).filter((item) => window.CTMSentEcho?.isHumanPromptTurn?.(item) && !isOptimisticPhoneTimelineMessage(item)).map((item) => ({ timestampMs: timelineTimestampMs(item) })), submissions: activeRemoteSubmissionEntries() })) return false;
    if (timelineMessagesCoverPhonePrompt(coveredMessages, text)) return false;
    const timestamp = remoteSubmissionPromptEchoTimestamp(submission);
    return Date.now() - timestamp <= REMOTE_SUBMISSION_PROMPT_ECHO_MAX_AGE_MS;
  }

  function localOutboxStatusMessage(entry) {
    if (!navigator.onLine) return deliveryCopy('offline');
    const line = window.CTMSendOutcome.statusLine(entry, { clientCopy: remoteOutboxClientCopy }); if (line) return line; // The in-session card shows the row's own sentence too (the same statusLine the composer shows), so a reconciling row never claims it is still queued
    if (entry?.lastError) return remoteSendErrorMessage({ message: entry.lastError });
    const status = String(entry?.status || 'queued');
    const target = deliveryTarget(entry?.sessionId);
    if (status === 'sending') return deliveryCopy('sending', target);
    if (status === 'retrying') return deliveryCopy('retrying', target);
    return deliveryCopy('queued', target);
  }

  function activeLocalOutboxSubmissionRows(coveredMessages = []) {
    return activeOutboxEntries()
      .filter(remoteOutboxEntryIsMessage)
      .filter((entry) => {
        const text = String(entry?.text || '').trim();
        return text && !timelineMessagesCoverPhonePrompt(coveredMessages, text, { durableOnly: true });
      })
      .map((entry) => ({
        id: entry.id,
        kind: 'outbox',
        status: String(entry.status || 'queued'),
        attention: !!entry.lastError,
        statusLabel: window.CTMSendOutcome.rowStatusLabel(entry), // The card's own word follows the vocabulary (reconciling → "Confirming delivery…", not_delivered → "Not sent")
        message: localOutboxStatusMessage(entry),
        textPreview: String(entry.text || '').trim(),
        updatedAt: Number(entry.enqueuedAt || 0) || Date.now(),
        duplicateCount: 1,
      }));
  }

  function activeAcceptedRemoteSubmissionRows(coveredMessages = []) {
    return activeRemoteSubmissionEntries()
      .filter((submission) => remoteSubmissionNeedsPromptEcho(submission, coveredMessages))
      .map((submission) => {
        const message = remoteSubmissionStatusMessage(submission);
        return {
          ...submission,
          kind: 'accepted',
          attention: false,
          statusLabel: 'Sent from phone',
          message: message
            ? `${message} Waiting for the session transcript to include it.`
            : deliveryCopy('accepted_row'),
          duplicateCount: submission.duplicateCount || 1,
        };
      });
  }

  function setRemoteSubmissionComposerStatus(submission, kind = '') {
    setComposerStatus(remoteSubmissionStatusMessage(submission), kind, null, { source: 'remote-submission' });
  }

  function clearRemoteSubmissionComposerStatus() {
    const status = composerElement('status');
    if (status?.dataset?.statusSource === 'remote-submission') {
      setComposerStatus('', '');
    }
  }

  function composerShowsRemoteSubmissionStatus() {
    const status = composerElement('status');
    return status?.dataset?.statusSource === 'remote-submission' &&
      !!String(status.textContent || '').trim();
  }

  function updateRemoteSubmissionComposerStatus(coveredMessages = []) {
    const unsettled = activeUnsettledRemoteSubmissions(coveredMessages);
    const pending = unsettled
      .slice()
      .reverse()
      .find((submission) => REMOTE_SUBMISSION_PENDING_STATUSES.has(submission.status));
    if (pending) {
      setRemoteSubmissionComposerStatus(pending);
      return true;
    }
    if (composerShowsRemoteSubmissionStatus()) {
      clearRemoteSubmissionComposerStatus();
    }
    return false;
  }

  function applyRemoteSubmissionStatus(raw, opts = {}) {
    const submission = normalizeRemoteSubmission(raw, opts);
    if (!submission) return false;
    // An accepted/durable status for this row's OWN message id settles it — in ANY state (push or poll).
    const settledRow = (!REMOTE_SUBMISSION_ACCEPTED_STATUSES.has(submission.status) && !REMOTE_SUBMISSION_DURABLE_STATUSES.has(submission.status))
      ? null : state.remoteOutbox.find((item) => String(item.command?.id || item.id) === submission.messageId);
    if (settledRow) removeRemoteOutboxEntry(settledRow.id);
    const previous = state.remoteSubmissions.get(submission.messageId);
    state.remoteSubmissions.set(submission.messageId, { ...(previous || {}), ...submission });
    const active = state.activeSession?.id === submission.sessionId;
    if (!active) return true;
    renderUnifiedTimeline();
    const wasUnsettled = previous && (
      REMOTE_SUBMISSION_PENDING_STATUSES.has(previous.status) ||
      REMOTE_SUBMISSION_ATTENTION_STATUSES.has(previous.status)
    );
    if (REMOTE_SUBMISSION_ATTENTION_STATUSES.has(submission.status)) {
      clearRemoteSubmissionComposerStatus();
    } else if (REMOTE_SUBMISSION_PENDING_STATUSES.has(submission.status)) {
      setRemoteSubmissionComposerStatus(submission);
    } else if (REMOTE_SUBMISSION_ACCEPTED_STATUSES.has(submission.status) && (wasUnsettled || opts.forceStatus)) {
      setComposerStatus(remoteSubmissionStatusMessage(submission), 'ok');
      scheduleDetailMessageRefresh('remote-submission', 250);
    }
    return true;
  }

  async function loadRemoteSubmissions(card, opts = {}) {
    const lease = mobilePrivateLease;
    if (!card?.id || !mobilePrivateReady || !privateLeaseCurrent(lease)) return [];
    try {
      const limit = Math.max(1, Math.min(80, Number(opts.limit || 30) || 30));
      const data = await api(`/api/remote/submissions?session_id=${encodeURIComponent(card.id)}&limit=${limit}`);
      if (!privateLeaseCurrent(lease) || state.activeSession?.id !== card.id) return [];
      const submissions = Array.isArray(data.submissions) ? data.submissions : [];
      let changed = false;
      for (const submission of submissions) {
        changed = applyRemoteSubmissionStatus(submission) || changed;
      }
      if (!changed) updateRemoteSubmissionComposerStatus();
      return submissions;
    } catch {
      return [];
    }
  }

  function removeRemoteOutboxEntry(id) {
    if (state.composerClaim?.entryId === id) state.composerClaim = { sessionId: '', entryId: '' }; // Dismissing (or delivering) the claimed row releases it
    const before = state.remoteOutbox.length;
    state.remoteOutbox = state.remoteOutbox.filter((entry) => entry.id !== id);
    if (state.remoteOutbox.length !== before) persistRemoteOutbox();
  }

  function requeueRemoteOutboxWithNewId(entry) {
    try {
      const index = state.remoteOutbox.findIndex((item) => item.id === entry.id);
      const id = remoteMessageId();
      const replacement = { ...entry, id, command: window.CTMMobileCommandOutcomePolicy.capture({ id, type: entry.command.type, body: entry.command.body }).tuple,
        attempts: 0, status: 'queued', lastError: '', nextAttemptAt: Date.now() + remoteOutboxRetryDelayMs(entry.attempts) };
      if (state.composerClaim?.entryId === entry.id) state.composerClaim = { ...state.composerClaim, entryId: id }; // Risk: the claim follows the re-mint
      if (index >= 0) state.remoteOutbox.splice(index, 1, replacement);
      persistRemoteOutbox();
    } catch {
      entry.status = 'not_delivered';
      entry.reason = 'not_dispatched';
      entry.effect = 'unknown';
      entry.action = 'resend';
      entry.lastError = 'Could not create a secure retry identity. Send it again or dismiss.';
      entry.nextAttemptAt = 0;
      persistRemoteOutbox();
    }
    updateRemoteOutboxStatus();
  }

  // One call into the state machine decides everything; the manualCheck park is gone.
  function markRemoteOutboxFailure(entry, err) {
    const decision = window.CTMSendOutcome.apply(entry, err?.payload, {
      status: Number(err?.status || 0), clientCopy: remoteOutboxClientCopy,
      transportError: !(err?.status || err?.payload) || err?.name === 'TimeoutError' || err?.name === 'AbortError',
      now: Date.now(),
    });
    if (decision.next === 'requeue_new_id' && remoteOutboxEntryIsMessage(entry)) { requeueRemoteOutboxWithNewId(entry); return; }
    // A same-id retry keeps the app's own machine wording — except the hub's OWN forwarded-unreachable 503 (lib/phone-owner-route.js _unreachablePayload), the one answer that proves the hub was reached and the box has not confirmed; that row names both.
    if (decision.next === 'retry_same') { entry.lastError = (remoteOutboxEntryIsMessage(entry) && window.CTMSendOutcome.isForwardedUnreachable(err?.payload, err?.status)) ? deliveryCopy('hub_forwarding', deliveryTarget(entry.sessionId)) : remoteSendErrorMessage(err); entry.nextAttemptAt = Date.now() + remoteOutboxRetryDelayMs(entry.attempts); }
    if (approvalRecoveryCardCurrent(entry)) { setControlStatus(window.CTMSendOutcome.statusLine(entry, { clientCopy: remoteOutboxClientCopy }), 'error'); renderDetailAlert(state.activeSession); }
    persistRemoteOutbox();
    updateRemoteOutboxStatus(); if (!remoteOutboxEntryIsMessage(entry)) globalThis.CTMPromptCard?.onOutboxResult?.(entry, { result: { ok: false, error: remoteOutboxErrorCode(err), input_seq: err?.payload?.result?.input_seq } }); globalThis.CTMPromptCardTriggers?.noteRefusal?.(entry.sessionId, responseErrorCode(err?.payload || {}, err?.code || err?.message || '')); // The refusal path reaches the card too, so its copy and its `input_seq` are not lost (zero net lines — this file sits at its ceiling). The two refused-send codes (waiting for approval, screen changed) re-open the card.
  }

  function remoteOutboxErrorCode(err) {
    const code = responseErrorCode(err?.payload || {}, err?.code || err?.message || '');
    return normalizedAuthErrorCode(code);
  }

  function remoteOutboxFailureIsRetryable(entry, err) {
    if (!entry) return false;
    if (window.CTMMobileCommandOutcomePolicy.classifyFailure(entry.command || entry, err) === 'not_delivered') return false;
    if (remoteOutboxEntryIsMessage(entry)) return true;
    const code = remoteOutboxErrorCode(err);
    const authCode = responseAuthErrorCode(err?.payload || {}, err?.code || err?.message || '');
    if (TRANSIENT_AUTH_RETRY_CODES.has(authCode)) return true;
    if (REMOTE_OUTBOX_RETRYABLE_ERRORS.has(code) || REMOTE_OUTBOX_RETRYABLE_ERRORS.has(authCode)) return true;
    if (REMOTE_OUTBOX_NON_RETRYABLE_ERRORS.has(code) || REMOTE_OUTBOX_NON_RETRYABLE_ERRORS.has(authCode)) return false;
    if (/^(choice|approval|invalid|unauthorized|insufficient|device|session_not)/.test(code)) return false;
    return true;
  }

  function finishRemoteOutboxAction(entry, response) {
    const type = String(entry?.type || ''); globalThis.CTMPromptCard?.onOutboxResult?.(entry, response); // The card remembers the ack's input_seq so its next tap carries after_input_seq.
    const result = response?.result?.result || response?.result || {};
    if (type === 'session.select_choice') {
      // An accepted `{request_id, answers}` submit is a delivery, not a menu tap —
      // the card shows `Answers sent.` until the next tail drops the form.
      if (entry.body?.request_id) {
        globalThis.CTMPromptCard?.noteFormOutcome?.(String(entry.body.request_id), 'sent');
        clearChoiceStillWaitingTimer();
        state.detail.choiceAction = emptyChoiceAction();
        setComposerStatus('Answers sent.', 'ok');
        renderUnifiedTimeline();
        return;
      }
      if (!terminalChoiceOutboxResultCurrent(entry)) return;
      const label = String(entry.body?.label || entry.body?.value || 'selection').trim();
      const submit = entry.body?.submit === true;
      const nav = entry.body?.nav === 'prev' || entry.body?.nav === 'next' ? entry.body.nav : '';
      const menuKey = String(currentRenderedTerminalChoice()?.actionKey || '');
      const perOption = !!menuKey && String(entry.actionKey || '') !== menuKey;
      // A checkbox toggle or a nav changes the form but never advances it: the card stays tappable.
      // Every other accepted tap is "sent" until a tail with a different menu proves the Mac advanced.
      const live = state.detail.liveTail?.choice;
      const tappedCheckbox = !submit && !!(live?.options || []).find((option) => String(option.value) === String(entry.body?.value || ''))?.checkbox;
      const toggle = !submit && (perOption || !!nav || tappedCheckbox || result.requiresSubmit === true);
      markTerminalChoiceActionSent(entry.actionKey, String(entry.body?.value || ''), toggle);
      setComposerStatus(
        nav
          ? deliveryCopy('action_done', deliveryTarget(entry.sessionId), { variant: nav === 'prev' ? 'nav_prev' : 'nav_next' })
          : submit ? 'Selection submitted.' : `Selected ${label}.`,
        'ok',
      );
      scheduleDetailMessageRefresh('choice', 250);
      refresh().catch(() => {});
      return;
    }
    if (type === 'approval.respond' && approvalRecoveryCardCurrent(entry, true)) {
      const text = deliveryCopy('action_done', deliveryTarget(entry.sessionId), { variant: entry.body?.decision === 'deny' ? 'denied' : 'approved' }); setControlStatus(text, 'ok'); setComposerStatus(text, 'ok');
      scheduleDetailMessageRefresh('approval', 250);
      refresh().catch(() => {});
      return;
    }
    if (type === 'session.cancel_stream') {
      const card = findSession(entry.sessionId) || state.activeSession;
      const memdaCancel = isNativeMemdaSession(card);
      if (memdaCancel) {
        setControlStatus(result.delivered === false ? 'Memda is already idle.' : 'Stop sent to Memda.', 'ok');
      } else {
        setControlStatus(deliveryCopy('action_done', deliveryTarget(entry.sessionId), { variant: 'esc' }), 'ok');
      }
      return;
    }
    if (type === 'session.submit_input') {
      // The server now reports whether the terminal actually advanced after
      // Enter (submitted), instead of always claiming success. On a no-op
      // (the agent didn't accept the Enter) leave the button enabled so the
      // user can retry, and say so plainly rather than a misleading "sent".
      const submitted = result.submitted !== false;
      markLiveTerminalSubmitActionDone(entry.actionKey, submitted);
      setComposerStatus(
        submitted
          ? 'Current terminal input sent.'
          : "Couldn't submit — the terminal didn't accept Enter. Try again.",
        submitted ? 'ok' : 'error',
      );
      scheduleDetailMessageRefresh('submit-input', 250);
      refresh().catch(() => {});
    }
  }

  // The shared chat conversation awaits each phone Memda turn's outbox
  // delivery result. Kept out of the entry itself (entries are persisted to
  // IndexedDB, and a promise cannot be cloned there); in-memory only — a reload
  // falls back to the transport's history poll.
  const memdaRelayOutcomes = new Map();

  function memdaRelayOutcome(entry) {
    const id = entry && entry.id;
    if (!id) return null;
    let slot = memdaRelayOutcomes.get(id);
    if (!slot) {
      slot = {};
      slot.promise = new Promise((resolve, reject) => { slot.resolve = resolve; slot.reject = reject; });
      // expected: nobody may await it (a non-chat caller); never an unhandled rejection.
      slot.promise.catch(() => {});
      memdaRelayOutcomes.set(id, slot);
    }
    return slot.promise;
  }

  function settleMemdaRelayOutcome(entry, remoteResult, err) {
    if (String(entry?.type || '') !== 'memda.send_message') return;
    const slot = memdaRelayOutcomes.get(entry.id);
    if (!slot) return;
    memdaRelayOutcomes.delete(entry.id);
    if (err) {
      slot.reject(err);
      return;
    }
    const result = remoteResult || {};
    const status = String(result.submission_status || result.status || '');
    if (result.ok === false || status === 'failed') {
      const provider = result.providerError && typeof result.providerError === 'object' ? result.providerError : null;
      const message = (provider && provider.userMessage) || result.message || result.error || 'Memda could not answer this message.';
      slot.reject(Object.assign(new Error(String(message)), {
        code: String(result.error || 'memda_chat_failed'),
        status: Number(result.status) || undefined,
        providerError: provider || undefined,
      }));
      return;
    }
    slot.resolve(typeof result.reply === 'string' && result.reply ? { reply: result.reply } : null);
  }

  function memdaTurnFailureResult(entry, err) {
    if (String(entry?.type || '') !== 'memda.send_message') return null;
    const result = err?.payload?.result;
    if (!result || typeof result !== 'object' || result.ok !== false) return null;
    return String(result.submission_status || '').toLowerCase() === 'failed' ? result : null;
  }

  function failRemoteOutboxAction(entry, err) {
    settleMemdaRelayOutcome(entry, null, err);
    const type = String(entry?.type || '');
    if (type === 'session.select_choice') {
      // A refused structured submit names the one honest sentence — the question was
      // already answered/timed out, or the body was rejected (the form stays editable to resubmit).
      if (entry.body?.request_id) {
        const requestId = String(entry.body.request_id);
        const code = remoteOutboxErrorCode(err);
        globalThis.CTMPromptCard?.noteFormOutcome?.(requestId, code === 'question_not_pending' ? 'not_pending' : 'error');
        setComposerStatus(code === 'question_not_pending'
          ? 'This question was already answered or timed out.'
          : 'Could not send these answers. Check each question and try again.', 'error');
        return;
      }
      if (!terminalChoiceOutboxResultCurrent(entry)) return;
      // A refused toggle never happened on the Mac: drop the optimistic flip so the row shows the
      // server state again.
      globalThis.CTMPromptCard?.clearToggleMarker?.(entry.actionKey);
      const code = remoteOutboxErrorCode(err);
      if (code === 'choice_stale' || code === 'choice_prompt_not_found') {
        handleTerminalChoiceNoLongerActive(entry.actionKey);
      } else {
        markTerminalChoiceActionFailed(entry.actionKey, code);
        setComposerStatus(remoteSendErrorMessage(err), 'error');
      }
      return;
    }
    if (type === 'session.submit_input') {
      markLiveTerminalSubmitActionDone(entry.actionKey, false);
      setComposerStatus(
        remoteOutboxErrorCode(err) === 'composer_empty'
          ? 'Nothing to send — the terminal input is empty.'
          : remoteSendErrorMessage(err),
        'error',
      );
      return;
    }
    if (type === 'approval.respond' && approvalRecoveryCardCurrent(entry, true)) {
      const text = approvalOutcomeMessage(remoteOutboxErrorCode(err), entry.sessionId) || remoteSendErrorMessage(err); setControlStatus(text, 'error'); setComposerStatus(text, 'error');
      return;
    }
    if (type === 'session.cancel_stream') {
      setControlStatus(remoteSendErrorMessage(err), 'error');
    }
  }

  function terminalChoiceOutboxResultCurrent(entry) {
    const body = entry?.body || {};
    const sessionId = String(entry?.sessionId || body.session_id || '');
    const current = currentRenderedTerminalChoice();
    const origin = captureDetailControlOrigin(state.activeSession);
    // A checkbox row key is the per-row `<menuKey>:<value>` form, not the menu key, so a
    // result still belongs to this menu when it equals the menu key or extends it.
    const entryKey = String(entry?.actionKey || '');
    const menuKey = String(current?.actionKey || '');
    const keyMatches = !!entryKey && !!menuKey && (entryKey === menuKey || entryKey.startsWith(`${menuKey}:`));
    return Boolean(origin && detailControlOriginCurrent(origin) && current && sessionId && String(body.session_id || sessionId) === sessionId
      && String(state.activeSession?.id || '') === sessionId
      && String(body.fingerprint || '') === current.fingerprint
      && Number(body.generation || 0) === current.generation
      && keyMatches);
  }

  function reconcileRemoteOutboxEntryTransport(entry) {
    if (!entry || entry.type !== 'memda.send_message') return true;
    const card = findSession(entry.sessionId);
    if ((!card || card._placeholder) && !state.sessionsLoaded) {
      entry.nextAttemptAt = Date.now() + 500;
      persistRemoteOutbox();
      return false;
    }
    if (card && isMemdaOwnedSession(card) && !isNativeMemdaSession(card)) {
      if (entry.attempts > 0) {
        // Re-targeted after an attempt — reconcile against the ORIGINAL id (the next same-id replay
        // settles the row from the box's receipt). Never re-target blind, never park.
        window.CTMSendOutcome.apply(entry, { ok: false, error: 'remote_command_unresolved' }, { status: 200, clientCopy: remoteOutboxClientCopy });
        persistRemoteOutbox();
        return true;
      }
      entry.type = 'session.send_message';
      entry.body = {
        session_id: entry.sessionId,
        text: entry.text,
      };
      entry.lastError = '';
      entry.status = 'queued';
      entry.command = window.CTMMobileCommandOutcomePolicy.capture({ id: entry.id, type: entry.type, body: entry.body }).tuple;
      persistRemoteOutbox();
    }
    return true;
  }

  async function deliverRemoteOutboxEntry(entry) {
    const lease = mobilePrivateLease;
    if (!mobilePrivateReady || !privateLeaseCurrent(lease) || !entry || pendingDurableOutboxWrites.has(entry.id)) return false;
    const continuityKey = mobilePrivateStateRuntime.continuityKey(lease);
    if (entry.privateContinuityKey !== continuityKey && entry.manualCheck !== true) return false;
    if (!window.CTMMobileCommandOutcomePolicy.automaticRetryAllowed(entry)) return false;
    if (!reconcileRemoteOutboxEntryTransport(entry)) return false;
    // No frozen command — nothing was ever sent, so this is an honest not_delivered.
    if (!entry.command) { window.CTMSendOutcome.notDispatched(entry); persistRemoteOutbox(); updateRemoteOutboxStatus(); return false; }
    const entryId = entry.id;
    entry.status = 'sending';
    entry.attempts = Math.max(0, Number(entry.attempts || 0) || 0) + 1;
    entry.lastError = '';
    persistRemoteOutbox();
    updateRemoteOutboxStatus();
    try {
      const response = await sendRemoteMessage(entry.command.type, entry.command.body, {
        messageId: entry.command.id,
        createdAt: new Date().toISOString(),
        retryTransientAuth: entry.manualCheck !== true,
      });
      if (!privateLeaseCurrent(lease)) { recoverAbandonedOutboxDelivery(); return false; } // as in the catch below: never drop an abandoned delivery
      if (!remoteOutboxEntryIsMessage(entry)) {
        removeRemoteOutboxEntry(entryId);
        finishRemoteOutboxAction(entry, response);
        if (approvalRecoveryCardCurrent(entry)) renderDetailAlert(state.activeSession);
        updateRemoteOutboxStatus();
        updateComposerState();
        return true;
      }
      const remoteResult = response?.result?.result || response?.result || {};
      settleMemdaRelayOutcome(entry, remoteResult, null);
      const submissionStatus = remoteResult.submission_status || remoteResult.status || '';
      if (submissionStatus) {
        applyRemoteSubmissionStatus({
          message_id: remoteResult.submission_id || entryId,
          session_id: entry.sessionId,
          message_type: entry.type,
          text_preview: entry.text,
          status: submissionStatus,
          // Never store a rendered sentence — an empty message lets
          // remoteSubmissionStatusMessage name the session's own machine live from the card.
          result: remoteResult.result || { message: '', reason: remoteResult.error || '' },
          updated_at: Date.now(),
        }, { forceStatus: true });
      }
      removeRemoteOutboxEntry(entryId);
      if (state.activeSession?.id === entry.sessionId) {
        renderUnifiedTimeline();
        if (!state.detail.messageIndexByKey.has(`stable:phone-queued-${entryId}`)) {
          appendStreamEvent({
            role: 'user',
            text: entry.text,
            timestamp: new Date().toISOString(),
            uuid: `phone-sent-${entryId}`,
          });
        }
        if (!updateRemoteOutboxStatus() && !updateRemoteSubmissionComposerStatus()) setComposerStatus(deliveryCopy('sent', deliveryTarget(entry.sessionId)), 'ok');
      }
      return true;
    } catch (err) {
      if (!privateLeaseCurrent(lease)) { recoverAbandonedOutboxDelivery(); return false; } // a scope change under an in-flight delivery otherwise drops the outcome and strands the row at 'sending'
      // Race: the card looked live but the session is actually asleep (deferred). Keep the
      // message queued (it delivers once the session is revived), but refresh so the card
      // flips to its deferred state and the Activate control appears, and tell the user.
      if (remoteOutboxEntryIsMessage(entry) && remoteErrorRequiresActivation(err)) {
        markRemoteOutboxFailure(entry, err);
        refresh().catch(() => {});
        if (state.activeSession?.id === entry.sessionId) {
          setComposerStatus(remoteSendErrorMessage(err), 'error');
        }
        return false;
      }
      // A refused structured form submit is a final answer for this form (the phone
      // shows the honest line and either hides or keeps the form editable) — never re-sent blind.
      if (entry.type === 'session.select_choice' && entry.body?.request_id) {
        removeRemoteOutboxEntry(entryId);
        failRemoteOutboxAction(entry, err);
        updateComposerState();
        return false;
      }
      // A Memda turn the server ran and reported failed (e.g. no provider) is a
      // final answer, not an ambiguous delivery: retrying would re-run the turn
      // and parking it would strand it with no card to check it from. Hand the
      // failure to the conversation, which shows it and offers its own resend.
      const memdaFailure = memdaTurnFailureResult(entry, err);
      if (memdaFailure) {
        settleMemdaRelayOutcome(entry, memdaFailure, null);
        removeRemoteOutboxEntry(entryId);
        failRemoteOutboxAction(entry, err);
        updateComposerState();
        return false;
      }
      if (entry.manualCheck || window.CTMMobileCommandOutcomePolicy.classifyFailure(entry.command || entry, err) !== 'delivered'
        || remoteOutboxFailureIsRetryable(entry, err)) {
        markRemoteOutboxFailure(entry, err);
        // Automatic retry has stopped: the conversation must not keep waiting.
        if (entry.status === 'not_delivered') settleMemdaRelayOutcome(entry, null, err);
      } else {
        removeRemoteOutboxEntry(entryId);
        failRemoteOutboxAction(entry, err);
        updateComposerState();
      }
      return false;
    }
  }

  async function drainRemoteOutbox() {
    const lease = mobilePrivateLease;
    if (!mobilePrivateReady || !privateLeaseCurrent(lease)) return;
    if (state.transientAuth) { updateRemoteOutboxStatus(); return; }
    if (state.remoteOutboxDraining) return;
    if (!state.remoteOutbox.length) return;
    if (!navigator.onLine) {
      updateRemoteOutboxStatus();
      return;
    }
    state.remoteOutboxDraining = true;
    try {
      while (state.remoteOutbox.length && navigator.onLine) {
        const now = Date.now();
        const continuityKey = mobilePrivateStateRuntime.continuityKey(lease);
        const entry = state.remoteOutbox.find((item) => !pendingManualOutboxChecks.has(item.id)
          && !pendingDurableOutboxWrites.has(item.id)
          && (item.privateContinuityKey === continuityKey || item.manualCheck === true)
          && window.CTMMobileCommandOutcomePolicy.automaticRetryAllowed(item)
          && (Number(item.nextAttemptAt || 0) || 0) <= now);
        if (!entry) break;
        await deliverRemoteOutboxEntry(entry);
        if (!privateLeaseCurrent(lease)) return;
      }
    } finally {
      state.remoteOutboxDraining = false; scheduleNextRemoteOutboxDrain(); // the latch is this page's serialization guard, never a lease property: a stale lease must not wedge the outbox (scheduleNext… self-guards the lease)
    }
  }

  async function sendRemoteMessage(type, body, opts = {}) {
    const lease = mobilePrivateLease;
    if (!privateLeaseCurrent(lease)) throw privateScopeChangedError();
    const command = window.CTMMobileCommandOutcomePolicy.capture({
      id: opts.messageId || opts.id || remoteMessageId(),
      type,
      body: body || {},
    }).tuple;
    const originAuth = state.auth;
    const createdAt = opts.createdAt || new Date().toISOString();
    let instance = state.remote?.instance || {};
    if (typeof instance.id !== 'string' || !instance.id.trim()) {
      await refreshRemoteStatus();
      if (!privateLeaseCurrent(lease)) throw privateScopeChangedError();
      instance = state.remote?.instance || {};
      if (typeof instance.id !== 'string' || !instance.id.trim()) {
        const err = new Error('CTM server identity is not available yet. Your draft is kept; retry when connected.');
        err.code = 'remote_target_unavailable';
        err.status = 503;
        err.remoteAcknowledged = false;
        throw err;
      }
    }
    const message = {
      id: command.id,
      type: command.type,
      version: 1,
      account_id: instance.relay_account_id || 'local',
      instance_id: instance.id,
      device_id: originAuth?.deviceId || '',
      created_at: createdAt,
      body: command.body,
    };
    const postMessage = () => api('/api/remote/messages', {
      method: 'POST',
      body: { message },
      // A hung transport is not an answer. The deadline turns it into a TimeoutError, which
      // markRemoteOutboxFailure reads as `transportError` → the row reconciles (never parks).
      timeoutMs: window.CTMRemoteOutcomeCodes.SEND_DEADLINE_MS,
    });
    let response;
    try {
      if (!privateLeaseCurrent(lease)) throw privateScopeChangedError();
      response = await postMessage();
      if (!privateLeaseCurrent(lease)) throw privateScopeChangedError();
    } catch (err) {
      if (!privateLeaseCurrent(lease)) throw privateScopeChangedError();
      if (shouldRetryMobileAuth(err) && opts.retryTransientAuth !== false) {
        err.remoteAcknowledged = false;
        const recovered = await recoverTransientMobileAuthForAction(err, lease);
        if (!privateLeaseCurrent(lease)) throw privateScopeChangedError();
        if (recovered) {
          if (!privateLeaseCurrent(lease)) throw privateScopeChangedError();
          try {
            response = await postMessage();
            if (!privateLeaseCurrent(lease)) throw privateScopeChangedError();
          } catch (retryErr) {
            if (!privateLeaseCurrent(lease)) throw privateScopeChangedError();
            if (retryErr?.status || retryErr?.payload) retryErr.remoteAcknowledged = !shouldRetryMobileAuth(retryErr);
            throw retryErr;
          }
        }
      }
      if (!response) {
        if (err?.status || err?.payload) err.remoteAcknowledged = !shouldRetryMobileAuth(err);
        throw err;
      }
    }
    if (!privateLeaseCurrent(lease)) throw privateScopeChangedError();
    if (!response.ok || response.result?.ok === false) {
      const err = new Error(responseErrorMessage(response, 'remote_message_failed'));
      err.payload = response;
      err.code = responseErrorCode(response, err.message);
      err.remoteAcknowledged = !shouldRetryMobileAuth(err);
      throw err;
    }
    if (!privateLeaseCurrent(lease)) throw privateScopeChangedError();
    return response;
  }

  function setDetailSessionChromeVisible(visible) {
    const status = $('detail-status');
    const timeline = $('detail-timeline-toggle');
    const composer = $('detail-composer');
    if (status) status.hidden = !visible;
    if (timeline) timeline.hidden = !visible;
    if (composer) composer.hidden = !visible;
    if (!visible) {
      const alert = $('detail-alert');
      const controls = $('detail-controls');
      const sessionActions = $('detail-session-actions');
      if (alert) { alert.hidden = true; alert.innerHTML = ''; }
      if (controls) { controls.hidden = true; controls.innerHTML = ''; }
      if (sessionActions) sessionActions.innerHTML = '';
      hideMobileSkillPicker();
      hideSendMenu();
      closeModelPicker();
      phoneModelSheet?.hideControl();
    }
  }

  function docViewerTitle() {
    return basename(state.docViewer.document?.relativePath || state.docViewer.path || state.docViewer.document?.path || 'Document');
  }

  function docViewerMeta() {
    const doc = state.docViewer.document;
    const path = doc?.relativePath || state.docViewer.path || doc?.path || '';
    const context = doc?.projectRoot || state.docViewer.cwd || '';
    const parts = [path ? compactPath(path) : 'Markdown document'];
    if (state.docViewer.line) parts.push(`line ${state.docViewer.line}`);
    if (context) parts.push(compactPath(context));
    return parts.join(' · ');
  }

  function setDocumentDetailChrome() {
    setDetailSessionChromeVisible(false);
    const title = $('detail-title');
    if (title) {
      title.classList.remove('editing', 'saving');
      title.textContent = docViewerTitle();
      title.tabIndex = -1;
      title.removeAttribute('role');
      title.removeAttribute('aria-label');
      title.removeAttribute('title');
    }
    const meta = $('detail-meta');
    if (meta) meta.textContent = docViewerMeta(); const dm = $('detail-machine'); if (dm) { dm.innerHTML = ''; dm.hidden = true; } // The doc viewer names no box — clear the header tag (line-neutral)
  }

  function mobileDocBlocks(doc) {
    if (Array.isArray(doc?.blocks) && doc.blocks.length) return doc.blocks;
    const lines = Array.isArray(doc?.lines) ? doc.lines : [];
    return [{
      id: 'document',
      lineStart: 1,
      lineEnd: Math.max(1, lines.length),
    }];
  }

  function mobileDocRawForBlock(doc, block) {
    const start = Math.max(1, Number(block?.lineStart || 1) || 1);
    const end = Math.max(start, Number(block?.lineEnd || start) || start);
    const lines = Array.isArray(doc?.lines) ? doc.lines : [];
    return lines
      .slice(start - 1, end)
      .map((line) => typeof line === 'string' ? line : line?.text || '')
      .join('\n');
  }

  function renderMobileDocumentBody() {
    const docState = state.docViewer;
    if (docState.loading) {
      return '<div class="mobile-doc-state" role="status">Loading document...</div>';
    }
    if (docState.error) {
      return `<div class="mobile-doc-state error" role="alert">Failed to open document: ${esc(docState.error)}</div>`;
    }
    const doc = docState.document;
    if (!doc) {
      return '<div class="mobile-doc-state">No document loaded.</div>';
    }
    const line = Math.max(1, Number(doc.line || docState.line) || 1);
    const blocks = mobileDocBlocks(doc);
    const blocksHtml = blocks.map((block, index) => {
      const start = Math.max(1, Number(block.lineStart || 1) || 1);
      const end = Math.max(start, Number(block.lineEnd || start) || start);
      const active = line >= start && line <= end;
      const raw = mobileDocRawForBlock(doc, block);
      return `<section class="mobile-doc-block ${active ? 'active' : ''}" data-block-index="${index}" data-line-start="${start}" data-line-end="${end}">
        <div class="mobile-doc-lines">${start}${end !== start ? '-' + end : ''}</div>
        <div class="mobile-doc-markdown">${mobileMarkdownToSafeHtml(raw)}</div>
      </section>`;
    }).join('');
    return `<article class="mobile-doc-viewer" data-doc-path="${esc(doc.path || docState.path)}">
      <header class="mobile-doc-heading">
        <strong>${esc(doc.relativePath || docState.path || doc.path || 'Document')}</strong>
        <span>Line ${line}</span>
      </header>
      ${blocksHtml || '<div class="mobile-doc-state">Document is empty.</div>'}
    </article>`;
  }

  let mobileNativeSubagentReviewAdapter = null;
  function openNativeSubagentReview(row) { mobileNativeSubagentReviewAdapter?.activate(row); }

  function handleNativeSubagentReviewKeydown(event) {
    if (event.key !== 'Enter' && event.key !== ' ') return;
    const row = eventPathClosest(event, '[data-native-review-lead][data-native-review-key]');
    if (!row || eventPathClosest(event, 'button, a, input, select, textarea, [contenteditable="true"]')) return;
    event.preventDefault(); event.stopImmediatePropagation();
    openNativeSubagentReview(row);
  }

  function renderMobileDocumentViewer() {
    const detail = $('detail-view');
    const box = $('detail-messages');
    if (!detail || !box || !state.docViewer.open) return;
    detail.classList.add('active');
    detail.setAttribute('aria-hidden', 'false');
    setDocumentDetailChrome();
    box.dataset.timelineMode = 'document';
    box.removeAttribute('role');
    box.removeAttribute('aria-label');
    box.innerHTML = renderMobileDocumentBody();
    syncDetailLayoutMode();
    lockDetailBackgroundScroll();
    requestAnimationFrame(() => {
      const active = box.querySelector('.mobile-doc-block.active');
      if (active) box.scrollTop = Math.max(0, active.offsetTop - 18);
      else box.scrollTop = 0;
    });
  }

  function replaceHash(hash) {
    history.replaceState(null, '', location.pathname + location.search + hash);
  }

  async function openMobileDocumentReview(filePath, line, opts = {}) {
    const path = String(filePath || '').trim();
    const targetLine = Math.max(1, Number(line) || 1);
    const seq = ++state.docViewer.requestSeq;
    state.docViewer.open = true;
    state.docViewer.loading = true;
    state.docViewer.error = '';
    state.docViewer.path = path;
    state.docViewer.line = targetLine;
    state.docViewer.cwd = opts.cwd || '';
    state.docViewer.sessionId = opts.sessionId || state.activeSession?.id || '';
    state.docViewer.machine = typeof opts.machine === 'string' ? opts.machine : phoneReviewMachine(state.docViewer.sessionId);
    state.docViewer.document = null;
    state.docViewer.review = null;
    renderMobileDocumentViewer();

    const routeParams = new URLSearchParams();
    routeParams.set('type', 'doc');
    routeParams.set('path', path);
    routeParams.set('line', String(targetLine));
    if (state.docViewer.cwd) routeParams.set('cwd', state.docViewer.cwd);
    if (state.docViewer.sessionId) routeParams.set('session', state.docViewer.sessionId); if (state.docViewer.machine) routeParams.set('machine', state.docViewer.machine);
    replaceHash('#review&' + routeParams.toString());

    try {
      const apiParams = new URLSearchParams();
      apiParams.set('path', path);
      apiParams.set('line', String(targetLine));
      if (state.docViewer.cwd) apiParams.set('cwd', state.docViewer.cwd);
      if (state.docViewer.sessionId) apiParams.set('sessionId', state.docViewer.sessionId);
      const data = await api(ReviewTarget.url('/api/reviews/document?' + apiParams.toString(), state.docViewer.machine));
      if (seq !== state.docViewer.requestSeq || !state.docViewer.open) return;
      state.docViewer.loading = false;
      state.docViewer.document = data.document || null;
      state.docViewer.review = data.review || null;
      state.docViewer.line = Math.max(1, Number(state.docViewer.document?.line || targetLine) || 1);
      renderMobileDocumentViewer();
      if (state.docViewer.document?.path) {
        const canonicalParams = new URLSearchParams();
        canonicalParams.set('type', 'doc');
        canonicalParams.set('path', state.docViewer.document.path);
        canonicalParams.set('line', String(state.docViewer.line));
        if (state.docViewer.sessionId) canonicalParams.set('session', state.docViewer.sessionId); if (state.docViewer.machine) canonicalParams.set('machine', state.docViewer.machine);
        replaceHash('#review&' + canonicalParams.toString());
      }
    } catch (err) {
      if (seq !== state.docViewer.requestSeq || !state.docViewer.open) return;
      state.docViewer.loading = false;
      state.docViewer.error = reviewMachineRefusal(err) || err?.message || 'unknown_error';
      renderMobileDocumentViewer();
    }
  }

  function openMobileDocumentReference(raw, opts = {}) {
    const parsed = window.CTMDocLinks && typeof window.CTMDocLinks.splitReference === 'function'
      ? window.CTMDocLinks.splitReference(raw, opts.line)
      : { path: String(raw || ''), line: opts.line || 1 };
    const context = { ...mobileDocumentContext(), ...opts };
    return openMobileDocumentReview(parsed.path, parsed.line, context);
  }

  function closeMobileDocumentViewer() {
    state.docViewer.open = false;
    state.docViewer.loading = false;
    state.docViewer.error = '';
    state.docViewer.document = null;
    state.docViewer.review = null;
    state.docViewer.requestSeq += 1;
    if (state.activeSession) {
      setDetailSessionChromeVisible(true);
      updateDetailChrome(state.activeSession);
      renderUnifiedTimeline({ forceBottom: false });
      replaceHash('#agent/' + encodeURIComponent(state.activeSession.id));
      return;
    }
    closeDetailShell();
    const tab = /^(status|agents|memda|search|more)$/.test(state.activeTab || '') ? state.activeTab : 'status';
    setTab(tab);
    replaceHash(`#${tab}`);
  }

  async function openDetail(id) {
    const card = ensureSessionCard(id);
    const keepTimeline = String(state.activeSession?.id || '') === String(card.id) && state.detail.messages.length > 0; // re-opening the session the detail view ALREADY shows keeps the timeline it has — no resetDetailTimeline, no cache restore, no repaint
    // An EXITED routed worker card
    // opens the read-only transcript dialog instead of an empty live view. A live worker (or any
    // other card) falls through to the ordinary detail unchanged.
    if (mobileNativeSubagentReviewAdapter?.openWorker?.(card) === true) return;
    retireDetailWorkflowView();
    detailWorkflowView = {
      lease: mobilePrivateLease,
      sessionId: String(card.id),
      agent: detailWorkflowAgentIdentity(card),
    };
    if (state.activeStreamSessionId && state.activeStreamSessionId !== card.id) unsubscribeActiveStream(state.activeStreamSessionId);
    // The exact-request sheet belongs to the session it shows; close it when the detail
    // view moves to a different session so Approve can never answer another card.
    if (state.approvalSheet && state.approvalSheet.sessionId !== card.id) closeApprovalRequestSheet();
    state.docViewer.open = false;
    setDetailSessionChromeVisible(true);
    state.activeSession = card;
    state.activeStreamSessionId = card.id;
    // Opening a session OWNS the hash — `#agent/<id>`, the exact form
    // handleDeepLink (14583) parses — so a reload re-opens THIS session on its live tail instead of
    // dropping the owner on the card list. `replaceHash` is history.replaceState: it never fires
    // `hashchange`, so this cannot re-enter handleDeepLink, and re-writing the hash the owner arrived
    // with is a no-op. `closeDetail` below clears it again on the way back to the list.
    replaceHash('#agent/' + encodeURIComponent(card.id));
    // An ask already open for this session is shown before any frame arrives.
    phoneAccessSeedBanners().catch(() => {});
    phonePresence.onDetailOpened(); // A new detail view starts its own idle clock
    render(); if (typeof mountPhoneGrantCards === 'function') mountPhoneGrantCards({ api, getSession: () => state.activeSession, runAuthorizedAction: (...args) => privateQueueActions.runMutation(...args) }); // The owner's pending grant cards on the phone's session view (public/js/core/grant-card.js; 10 s poll, EM sessions only) — one authorized send per tap (appended, net 0)
    if (!keepTimeline) resetDetailTimeline(card.id);
    resetPromptHistory(card.id);
    state.controlStatus = { sessionId: card.id, text: '', kind: '' };
    updateDetailChrome(card);
    setComposerStatus('', '', null, { releaseClaim: true }); // Opening a session releases the claim
    hideMobileSkillPicker();
    clearComposerAttachments();
    setComposerText('', { focus: false, cursor: false });
    autoSizeComposer();
    updateComposerState();
    updateRemoteOutboxStatus();
    $('detail-view').classList.add('active');
    $('detail-view').setAttribute('aria-hidden', 'false');
    syncDetailLayoutMode();
    lockDetailBackgroundScroll();
    updateComposerState();
    if (!keepTimeline) {
      const restored = restoreDetailTimelineSnapshot(card, { forceBottom: true });
      state.detail.etag = restored.etag || null;
      state.detail.windowSig = String((restored.restored ? readDetailTimelineEntry(card.id) : null)?.windowSig || ''); // The v2 entry's OWN window, so the first check sends its validator instead of a stale one
      if (!restored.restored) $('detail-messages').innerHTML = card._placeholder ? '<div class="empty-state">Loading session context. You can still type and send a prompt.</div>' : '<div class="empty-state">Connecting to live stream...</div>';
    }
    subscribeActiveStream(card.id).catch(() => {});
    warmPromptHistory(card).catch(() => {});
    loadRemoteSubmissions(card).catch(() => {});
    revalidateActiveTranscript(detailOpenedOnce ? 'open' : 'load'); detailOpenedOnce = true; // Opening is a RETURN like any other — one immediate conditional check, no forceBottom (renderUnifiedTimeline keeps the reading anchor, and an empty/at-bottom view still follows the bottom on its own)
  }

  function closeDetail() {
    if (state.docViewer.open) {
      closeMobileDocumentViewer();
      return;
    }
    closeDetailShell();
    // The owner is back at the card list, so the hash must stop naming the
    // session — otherwise a reload re-opens a detail view the owner just left. Only the `#agent/` form is
    // replaced, so another view's hash (`#review&…`) is never clobbered; `replaceHash` is
    // history.replaceState (no `hashchange`), so this cannot loop back through handleDeepLink.
    if (/^#agent\//.test(location.hash || '')) {
      replaceHash(`#${/^(status|agents|memda|search|more)$/.test(state.activeTab || '') ? state.activeTab : 'status'}`);
    }
  }

  function closeDetailShell() {
    retireDetailWorkflowView();
    const closingSessionId = state.activeSession?.id || state.detail.sessionId || '';
    if (state.activeTab === 'status' && isDetailSplitLayout() && closingSessionId) {
      state.statusDefaultDetail.suppressedSessionId = closingSessionId;
    }
    unsubscribeActiveStream(state.activeStreamSessionId || state.activeSession?.id);
    // Leaving the detail view clears the idle clock and the paused chip with it.
    phonePresence.onDetailClosed();
    state.docViewer.open = false;
    if (state.approvalSheet && state.approvalSheet.sessionId !== '') closeApprovalRequestSheet();
    state.activeSession = null;
    state.activeStreamSessionId = null;
    phoneAccessPaintBanner(); // An ask's banner belongs to the session the detail view showed
    setDetailSessionChromeVisible(true);
    resetDetailTimeline(null);
    clearChoiceStillWaitingTimer();
    state.detail.choiceAction = emptyChoiceAction();
    state.detail.freeTextAnswer = null;
    state.detail.submitInputAction = { inFlightKey: '', completedKey: '', completedAt: 0 };
    resetPromptHistory(null);
    setComposerStatus('', '', null, { releaseClaim: true }); // Closing a session releases the claim
    hideMobileSkillPicker();
    hideSendMenu();
    closeModelPicker();
    clearComposerAttachments();
    state.composerSending = false;
    state.controlSending = false;
    const controls = $('detail-controls');
    if (controls) {
      controls.hidden = true;
      controls.innerHTML = '';
    }
    updateComposerState();
    $('detail-view').classList.remove('active');
    $('detail-view').setAttribute('aria-hidden', 'true');
    syncDetailLayoutMode();
    unlockDetailBackgroundScroll();
    render();
  }

  function isReviewOpen() { return !!state.review.open; }

  function setReviewStatus(msg, kind) { const el = $('review-status'); if (el) { el.textContent = msg || ''; el.dataset.kind = kind || ''; } }

  async function openReview({ project, sessionId = '', base = '', type = 'code', machine }) {
    const seq = ++state.review.requestSeq;
    Object.assign(state.review, {
      open: true, loading: true, error: '', type, project, sessionId, base, machine: typeof machine === 'string' ? machine : phoneReviewMachine(sessionId),
      fromSessionId: isDetailOpen() ? (state.activeSession?.id || '') : '',
      reviewId: null, errorCode: '', files: [], activeFile: '', comments: [], document: null,
      verdict: '', overall: '',
    });
    if (state.docViewer.open || isDetailOpen()) closeDetailShell();
    $('review-view').classList.add('active');
    $('review-view').setAttribute('aria-hidden', 'false');
    lockDetailBackgroundScroll();
    renderReview();
    try {
      if (type === 'doc') await loadReviewDocument(seq);
      else await loadReviewDiff(seq);
    } catch (err) {
      if (seq !== state.review.requestSeq) return;
      state.review.loading = false; state.review.error = reviewErrorMessage(err); state.review.errorCode = reviewErrorCode(err);
      renderReview();
    }
  }

  function closeReview() {
    state.review.open = false;
    $('review-view').classList.remove('active');
    $('review-view').setAttribute('aria-hidden', 'true');
    unlockDetailBackgroundScroll();
    render();
  }

  function setReviewVerdict(verdict) { state.review.verdict = verdict; }

  async function sendReviewBack() {
    const r = state.review;
    if (!r.verdict) return;
    const { requestSeq: reviewSeq, reviewId, sessionId: reviewSessionId, verdict: reviewVerdict } = r;
    const open = r.comments.filter(c => (c.status || 'open') === 'open');
    let composed = '';
    if (reviewId && open.length) {
      const res = await api(ReviewTarget.url(`/api/reviews/${reviewId}/compose`, r.machine)).catch(() => null);
      composed = (res && res.prompt) || '';
    }
    if (state.review.requestSeq !== reviewSeq || !state.review.open) return;
    const head = MobileReviewCore.verdictPrompt({ verdict: reviewVerdict, overall: r.overall, commentCount: open.length });
    const text = composed ? `${head}\n\n${composed}` : head;
    if (!reviewSessionId) { setReviewStatus('No linked session to send to', 'error'); return; }
    if (open.length > 0 && composed === '') setReviewStatus('Couldn\'t attach comments — sent verdict only', 'warn');
    try {
      await enqueueRemoteAction('session.send_message', { session_id: reviewSessionId, text }, { actionKind: 'review_send' });
      if (state.review.requestSeq !== reviewSeq || !state.review.open || state.review.sessionId !== reviewSessionId) return;
      const approvedSessionId = reviewSessionId;
      const approving = reviewVerdict === 'approve';
      closeReview();
      // Approve on a worktree target → offer the existing worktree-finish flow.
      // Guarded by worktreeFinishTarget so a non-worktree approve doesn't pop an empty sheet/toast.
      if (approving) {
        const card = findSession(approvedSessionId);
        if (card && worktreeFinishTarget(card)) {
          openWorktreeFinishSheetFromElement({ dataset: { worktreeSession: approvedSessionId } });
        }
      }
    } catch (err) {
      if (state.review.requestSeq === reviewSeq && state.review.open) {
        setReviewStatus(err.message || 'Could not queue the review send', 'error');
      }
    }
  }

  async function loadReviewDiff(seq) {
    const r = state.review;
    const baseInfo = await api(ReviewTarget.url(`/api/reviews/base-info?project=${encodeURIComponent(r.project)}`, r.machine)).catch(() => null);
    if (seq !== r.requestSeq) return;
    if (!r.base) r.base = (baseInfo && baseInfo.defaultBase) || '';
    const data = await api(ReviewTarget.url(`/api/reviews/diff?project=${encodeURIComponent(r.project)}&base=${encodeURIComponent(r.base)}`, r.machine));
    if (seq !== r.requestSeq) return;
    r.files = data.files || [];
    r.activeFile = r.files.length ? r.files[0].path : '';
    r.loading = false;
    renderReview();
  }

  // The review record is created only when a comment needs it; reading a diff never does.
  async function ensureReviewRecord() {
    const r = state.review;
    if (r.reviewId) return r.reviewId;
    const created = await api(ReviewTarget.url('/api/reviews', r.machine), { method: 'POST', body: { session_id: r.sessionId || null, project_path: r.project, base_ref: r.base } });
    r.reviewId = created.id;
    if (!r.reviewId) throw new Error('Review was not started.');
    return r.reviewId;
  }

  // The review error copy is pure and lives in public/js/mobile-review-core.js (unit-tested there); a
  // machine_unreachable refusal also raises the phone's toast.
  function reviewErrorCode(err) { return MobileReviewCore.reviewErrorCode(err); }
  function reviewMachineRefusal(err) { const message = MobileReviewCore.machineRefusalText(err); if (message) toast(message); return message; }
  function reviewErrorMessage(err) { reviewMachineRefusal(err); return MobileReviewCore.reviewErrorMessage(err); }

  async function loadReviewDocument(seq) {
    const r = state.review;
    const data = await api(ReviewTarget.url('/api/reviews/document-review', r.machine), { method: 'POST', body: { path: r.project, cwd: r.sessionCwd || '', session_id: r.sessionId || null, line: 1 } });
    if (seq !== r.requestSeq) return;
    r.reviewId = data.id; r.document = data.document || null; r.comments = (data.review && data.review.comments) || [];
    r.loading = false; renderReview();
  }

  function reviewMarkdownToHtml(md) {
    const text = String(md || '');
    if (typeof marked !== 'undefined' && typeof DOMPurify !== 'undefined') {
      const clean = DOMPurify.sanitize(marked.parse(text, { breaks: true, gfm: true }));
      if (window.hljs) {
        const tmp = document.createElement('div'); tmp.innerHTML = clean;
        tmp.querySelectorAll('pre code').forEach(b => { const l = [...b.classList].find(c => c.startsWith('language-')); if (l && hljs.getLanguage(l.slice(9))) { try { hljs.highlightElement(b); } catch {} } });
        return tmp.innerHTML;
      }
      return clean;
    }
    return esc(text);
  }

  function highlightLine(text, language) {
    const s = String(text || '');
    if (!s) return '';
    if (window.hljs && language && hljs.getLanguage && hljs.getLanguage(language)) {
      try { return hljs.highlight(s, { language, ignoreIllegal: true }).value; } catch {}
    }
    return esc(s);
  }

  function renderReviewDiff(body) {
    const r = state.review;
    if (!r.files.length) { body.innerHTML = '<div class="empty-state">No changes detected.</div>'; return; }
    const file = r.files.find(f => f.path === r.activeFile) || r.files[0];
    const nw = file.untracked ? ' <span class="rv-new">new</span>' : '';
    if (file.isBinary) { body.innerHTML = `<div class="review-file-head">${esc(file.path)}${nw}</div><div class="empty-state">Binary file</div>`; return; }
    if (file.tooLarge) { body.innerHTML = `<div class="review-file-head">${esc(file.path)}${nw}</div><div class="empty-state">New file, ${Math.round(file.size / 1024)} KB — too large to show</div>`; return; }
    if (file.isNew && (!file.hunks || !file.hunks.length)) { body.innerHTML = `<div class="review-file-head">${esc(file.path)}${nw}</div><div class="empty-state">Empty file</div>`; return; }
    const rows = MobileReviewCore.diffFileToRows(file);
    const html = rows.map(row => {
      if (row.kind === 'hunk') return `<div class="rv-hunk">${esc(row.text)}</div>`;
      const num = row.kind === 'del' ? (row.oldNum ?? '') : (row.newNum ?? ''); const side = row.kind === 'del' ? 'old' : 'new';
      return `<div class="rv-line ${esc(row.kind)}" data-line="${esc(num)}" data-side="${side}">`
        + `<span class="rv-num">${esc(num)}</span>` + `<span class="rv-code">${highlightLine(row.text, file.language)}</span></div>`;
    }).join('');
    body.innerHTML = `<div class="review-file-head">${esc(file.path)}${nw} <span class="rv-stat">+${esc(file.additions)} −${esc(file.deletions)}</span></div>`
      + `<div class="rv-toolbar"><button class="rv-toolbar-btn" data-rv-comment-scope="file">Comment on this file</button><button class="rv-toolbar-btn" data-rv-comment-scope="overall">Overall comment</button></div>`
      + `<div class="rv-diff">${html}</div>`;
  }

  function selectReviewFile(path) { state.review.activeFile = path; renderReview(); $('review-body').scrollTop = 0; }

  function renderReviewDocument(body) {
    const doc = state.review.document;
    if (!doc) { body.innerHTML = '<div class="empty-state">No document.</div>'; return; }
    const md = (doc.lines || []).map(l => l.text).join('\n');
    body.innerHTML = `<article class="rv-doc">${reviewMarkdownToHtml(md)}</article>`;
  }

  function openReviewSheet(kind) { state.reviewSheet.open = true; state.reviewSheet.kind = kind; renderReviewSheet(); }
  function closeReviewSheet() { state.reviewSheet.open = false; renderReviewSheet(); }

  // The exact-request sheet. The full parked hook request, one place, Approve/Deny through
  // the same approval.respond relay. state.approvalSheet.sessionId is the open card's id.
  function openApprovalRequestSheet(cardId) {
    const card = findSession(cardId) || (state.activeSession?.id === cardId ? state.activeSession : null);
    if (!card) { toast('No approval is waiting.'); return; }
    const wait = cardWait(card);
    if (!wait?.approval) { toast('No approval is waiting.'); return; }
    state.approvalSheet = { sessionId: card.id };
    renderApprovalRequestSheet();
  }
  function closeApprovalRequestSheet() {
    state.approvalSheet = null;
    renderApprovalRequestSheet();
  }
  function renderApprovalRequestSheet() {
    const sheet = $('approval-request-sheet');
    if (!sheet) return;
    const openId = state.approvalSheet?.sessionId || '';
    const card = openId ? (findSession(openId) || (state.activeSession?.id === openId ? state.activeSession : null)) : null;
    const wait = cardWait(card);
    const a = wait?.approval;
    // Truth comes from the server; once the wait is gone the sheet closes with the banner.
    if (!card || !a) {
      sheet.hidden = true;
      sheet.innerHTML = '';
      if (state.approvalSheet && !a) state.approvalSheet = null;
      return;
    }
    const lines = approvalBannerLines(wait);
    const rows = approvalRequestSheetRows(card, wait, a, lines);
    const controlStatus = state.controlStatus?.sessionId === card.id ? state.controlStatus : {};
    sheet.hidden = false;
    sheet.innerHTML = `
      <section class="model-picker-sheet approval-request-sheet" role="dialog" aria-modal="true" aria-label="Approval request">
        <div class="model-picker-head">
          <h2>Approval request</h2>
          <button class="model-picker-close" type="button" data-approval-sheet-close aria-label="Close approval request sheet">×</button>
        </div>
        <div class="approval-request-body">
          ${rows.join('')}
          <p class="sheet-note">Rules are managed on the computer running CTM.</p>
          <div class="alert-actions approval-actions" aria-label="Approval actions">
            ${lines.respond.approve || lines.respond.deny ? '<div class="approval-prompt-mount" data-approval-mount="true"></div>' : ''}
            ${lines.respond.approve || lines.respond.deny ? '' : '<p class="approval-passive">Answer it in the terminal on your computer.</p>'}
            <button class="control-btn" type="button" data-detail-alert-dismiss="${esc(card.id)}">Dismiss</button>
          </div>
          <div class="control-status ${esc(controlStatus.kind || '')}" role="status" aria-live="polite">${esc(controlStatus.text || '')}</div>
        </div>
      </section>
    `;
    if (lines.respond.approve || lines.respond.deny) {
      // The same ONE renderer as the banner, with the sheet's own option-tap attribute. The sheet
      // answers only the request it shows: re-resolve the id from the sheet's own session and refuse if
      // the active session has moved on (the gate the deleted delegated handler carried).
      const approvalPrompt = window.CTMPhonePrompt.fromApprovalWait({ ...wait, sessionId: card.id }, { actionAttr: 'sheetApproval' });
      approvalPrompt.title = '';
      approvalPrompt.detail = '';
      for (const option of approvalPrompt.options) option.disabled = !!state.controlSending;
      window.CTMPromptCard.renderPromptInto(sheet.querySelector('[data-approval-mount]'), approvalPrompt, {
        onAnswer: (decision) => {
          const sheetId = String(state.approvalSheet?.sessionId || '');
          const sheetCard = sheetId ? findSession(sheetId) : null;
          const requestId = String(cardWait(sheetCard)?.approval?.requestId || '').trim();
          if (!sheetId || state.activeSession?.id !== sheetId || !requestId) {
            closeApprovalRequestSheet();
            setControlStatus('That approval is no longer on screen.', 'error');
            return;
          }
          sendApprovalResponse(decision, { approvalId: requestId }).catch((err) => {
            setControlStatus(err?.message || 'Could not send approval response.', 'error');
          });
        },
      });
    }
  }
  function approvalRequestSheetRows(card, wait, a, lines) {
    const row = (label, valueHtml) => `<div class="sheet-row"><span class="sheet-label">${esc(label)}</span><span class="sheet-value">${valueHtml}</span></div>`;
    const rows = [row('Title', esc(wait.label || ''))];
    rows.push(row('Command', `<pre class="approval-command">${esc(a.command || wait.label || '')}</pre>`));
    if (lines.reason) rows.push(row('Why escalated', esc(lines.reason)));
    if (a.requester) rows.push(row('Asked by', esc(`the ${a.requester} agent`)));
    if (lines.expires) rows.push(row('Expires in', esc(lines.expires.replace(/^Expires in /, ''))));
    rows.push(row('Session', esc(card.title || card.id || '')));
    return rows;
  }
  function renderReviewSheet() {
    const sheet = $('review-sheet'), list = $('review-sheet-list'); if (!sheet || !list) return;
    sheet.hidden = !state.reviewSheet.open;
    if (!state.reviewSheet.open) return;
    const r = state.review;
    if (state.reviewSheet.kind === 'files') {
      $('review-sheet-title').textContent = 'Files';
      const items = MobileReviewCore.fileSwitcherItems(r.files, r.comments);
      list.innerHTML = items.map(it => `<button class="rv-file-item ${it.path === r.activeFile ? 'active' : ''}" data-rv-file="${esc(it.path)}">`
        + `<span class="rv-file-name">${esc(it.path)}${it.untracked ? ' <span class="rv-new">new</span>' : ''}</span>` + `<span class="rv-file-stat"><span class="add">+${it.additions}</span> <span class="del">−${it.deletions}</span>${it.comments ? ` 💬${it.comments}` : ''}</span></button>`).join('');
    } else if (state.reviewSheet.kind === 'worktrees') {
      $('review-sheet-title').textContent = 'Branches with changes';
      list.innerHTML = renderWorktreeSummary(buildHomeFilteredView());
    } else if (state.reviewSheet.kind === 'base') {
      $('review-sheet-title').textContent = 'Compare against';
      const bases = [['--vs-main','vs main'],['--uncommitted','All uncommitted'],['','Working tree'],['--staged','Staged']];
      list.innerHTML = bases.map(([val,label]) => `<button class="rv-file-item ${val === r.base ? 'active' : ''}" data-rv-base="${esc(val)}">${esc(label)}</button>`).join('');
    }
  }

  function renderReview() {
    const body = $('review-body'); if (!body) return;
    const r = state.review;
    // Name the diff for what it is when the branch is known; fall back to "Review".
    const reviewCard = r.type === 'doc' ? null : (findSession(r.fromSessionId) || findSession(r.sessionId));
    const reviewBranch = sessionWorktreeDiff(reviewCard)?.branch;
    $('review-title').textContent = r.type === 'doc' ? 'Document' : reviewBranch ? `${reviewBranch} vs main` : 'Review';
    $('review-meta').textContent = compactPath(r.project || '');
    $('review-verdict').hidden = r.type === 'doc' ? false : !(r.files && r.files.length);
    if (r.loading) { body.innerHTML = '<div class="empty-state">Loading…</div>'; updateReviewVerdictCount(); return; }
    if (r.error) {
      body.innerHTML = `<div class="empty-state">${esc(r.error)}</div>`;
      updateReviewVerdictCount();
      return;
    }
    if (r.type === 'code') renderReviewDiff(body);
    else renderReviewDocument(body);
    updateReviewVerdictCount();
  }

  function openCommentComposer(anchor) {
    state.review._pendingAnchor = anchor;
    $('rv-comment-text').value = '';
    $('review-comment-sheet').hidden = false;
    $('rv-comment-label').textContent = anchor.scope === 'overall' ? 'Overall comment' : anchor.scope === 'file' ? `Comment on ${anchor.file}` : `Line ${anchor.line} · ${anchor.file}`;
    setTimeout(() => $('rv-comment-text').focus(), 50);
  }
  async function saveReviewComment() {
    const r = state.review, a = r._pendingAnchor; const text = $('rv-comment-text').value.trim();
    if (!text || !a) return;
    try { await ensureReviewRecord(); } catch (err) { setReviewStatus(reviewErrorMessage(err), 'error'); return; }
    const severity = $('rv-comment-severity').value || 'comment';
    let payload;
    if (a.scope === 'overall' || a.scope === 'file') payload = { file_path: a.file || r.activeFile || (r.document && r.document.path) || '', line_start: 1, line_end: 1, side: 'new', anchor_kind: a.scope === 'overall' ? 'page' : 'file', severity, body: text };
    else payload = { ...MobileReviewCore.commentAnchor(a), severity, body: text };
    const { id } = await api(ReviewTarget.url(`/api/reviews/${r.reviewId}/comments`, r.machine), { method: 'POST', body: payload });
    r.comments.push({ id, ...payload, status: 'open' });
    $('review-comment-sheet').hidden = true;
    renderReview(); updateReviewVerdictCount();
  }
  function updateReviewVerdictCount() {
    const open = state.review.comments.filter(c => (c.status || 'open') === 'open').length;
    $('review-comment-count').textContent = open ? `${open} comment${open === 1 ? '' : 's'}` : '';
  }

  function cardWait(card) { const w = card?.wait; return w && typeof w === 'object' && typeof w.kind === 'string' ? w : null; }

  // One pure derivation of the approval-banner lines from the wait record's approval payload.
  // No DOM, no state reads; the sheet and the banner both call it. reasonCode is NEVER rendered.
  function approvalBannerLines(wait, nowMs = Date.now()) {
    const a = wait?.approval && typeof wait.approval === 'object' ? wait.approval : null;
    const body = a?.description || wait?.label || 'A command is waiting for approval.';
    const reason = a?.reason || '';
    const requester = a?.requester ? `Asked by the ${a.requester} agent` : '';
    let expires = '';
    if (typeof a?.expiresAt === 'number' && Number.isFinite(a.expiresAt)) {
      const ms = a.expiresAt - nowMs;
      expires = ms > 0 ? `Expires in ${Math.max(1, Math.round(ms / 60000))} min, then Claude asks in the terminal` : 'Expiring now';
    }
    // The server says which answers the phone can land (wait.approval.respond); nothing is inferred here.
    const respond = { approve: a?.respond?.approve === true, deny: a?.respond?.deny === true };
    const footer = (a && !respond.approve && !respond.deny) || (a === null && !wait?.actionable) ? 'Answer it in the terminal on your computer.' : '';
    return { body, reason, requester, expires, footer, respond };
  }

  function renderDetailAlert(card) {
    const alert = $('detail-alert');
    const dismissed = !!(card?.dismissedToIdle || card?.dismissedToReady || card?.attentionDismissedActive || card?.attention_dismissed_active);
    const waiting = cardBucket(card) === 'needs_you' || /waiting/.test(card.status || '');
    const wait = cardWait(card);
    // A ready composer is not a banner — the composer below is the action. The row keeps its Needs You pill.
    if (!waiting || dismissed || !wait || wait.kind === 'input') { alert.hidden = true; alert.innerHTML = ''; return; }
    // The server-parsed live menu is the UI for a question; the banner only fills in until it arrives.
    if (wait.kind === 'choice' && visibleLiveTerminalChoiceForTail(state.detail.liveTail)) { alert.hidden = true; alert.innerHTML = ''; return; }
    const header = wait.kind === 'approval' ? 'Approval needed' : wait.kind === 'choice' ? 'Choice needed' : 'Interrupted';
    // The approval payload is the truth; non-approval kinds keep their legacy copy.
    const lines = wait.kind === 'approval'
      ? approvalBannerLines(wait)
      : {
        body: wait.label || (wait.kind === 'choice' ? 'A question is waiting in the terminal.' : 'Interrupted by a CTM restart.'),
        reason: '',
        requester: '',
        expires: '',
        respond: { approve: false, deny: false },
        footer: wait.kind === 'interrupted' ? 'Send a message to continue.' : '',
      };
    const body = lines.body;
    const footer = lines.footer;
    const isApproval = wait.kind === 'approval';
    alert.hidden = false;
    const controlStatus = state.controlStatus?.sessionId === card.id ? state.controlStatus : {};
    const canDismiss = statusManuallyDismissibleCard(card);
    const stuckApproval = isApproval ? state.remoteOutbox.find((item) => item.type === 'approval.respond' && item.sessionId === card.id && item.status === 'not_delivered' && String(item.body?.approval_id || '') === String(wait.approval?.requestId || '')) || null : null;
    alert.innerHTML = `
      <div class="detail-alert-head">
        <h3>${header}</h3>
        ${canDismiss ? `<button class="detail-alert-dismiss" type="button" data-detail-alert-dismiss="${esc(card.id)}" aria-label="${esc(`Dismiss ${card.title || card.id || 'session'} attention status`)}">Dismiss</button>` : ''}
      </div>
      <p class="detail-alert-body">${esc(body)}</p>
      ${lines.reason ? `<p class="detail-alert-reason">${esc(lines.reason)}</p>` : ''}
      ${lines.requester ? `<p class="detail-alert-requester">${esc(lines.requester)}</p>` : ''}
      ${lines.expires ? `<p class="detail-alert-expires">${esc(lines.expires)}</p>` : ''}
      ${isApproval && (lines.respond.approve || lines.respond.deny || wait.approval) ? `
        <div class="alert-actions approval-actions" aria-label="Approval actions">
          ${lines.respond.approve || lines.respond.deny ? '<div class="approval-prompt-mount" data-approval-mount="true"></div>' : ''}
          ${wait.approval ? `<button class="control-btn" type="button" data-detail-review-request="${esc(card.id)}">Details</button>` : ''}
        </div>
      ` : ''}
      ${isApproval ? `<div id="detail-control-status" class="control-status ${esc(controlStatus.kind || '')}" role="status" aria-live="polite">${esc(controlStatus.text || '')}</div>` : ''}
      ${stuckApproval ? `<div class="approval-recovery">${remoteOutboxManualCheckAllowed(stuckApproval) ? `<button type="button" class="row-action secondary" data-remote-outbox-retry="${esc(stuckApproval.id)}"${pendingManualOutboxChecks.has(stuckApproval.id) ? ' disabled aria-disabled="true"' : ''}>${esc(remoteOutboxRowAction(stuckApproval) || 'Send again')}</button>` : `<p class="approval-passive">${esc(stuckApproval.lastError || 'This saved action has no immutable delivery record, so its delivery cannot be checked from here.')}</p>`}</div>` : ''}
      ${footer ? `<p class="approval-passive">${esc(footer)}</p>` : ''}
    `;
    if (isApproval && (lines.respond.approve || lines.respond.deny)) {
      // The Approve/Deny rows are the ONE renderer's (prompt-card.js::renderPromptInto), fed by
      // the fromApprovalWait adapter. The prompt header is blank because the banner's own head/body/
      // reason/requester/expiry rows above ARE the header — the look does not move. The tap answers
      // through sendApprovalResponse, so every gate (owner mutation, private lease, offline
      // holder, inert when the hub is unreachable) still owns the decision.
      const approvalPrompt = window.CTMPhonePrompt.fromApprovalWait({ ...wait, sessionId: card.id }, { actionAttr: 'detailApproval' });
      approvalPrompt.title = '';
      approvalPrompt.detail = '';
      for (const option of approvalPrompt.options) option.disabled = !!state.controlSending;
      window.CTMPromptCard.renderPromptInto(alert.querySelector('[data-approval-mount]'), approvalPrompt, {
        onAnswer: (decision) => sendApprovalResponse(decision, { approvalId: String(cardWait(state.activeSession)?.approval?.requestId || '').trim() }).catch((err) => { // Resolve the request id at TAP time (the parent behaviour), not at render time.
          setControlStatus(err?.message || 'Could not send approval response.', 'error');
        }),
      });
    }
    bindRemoteOutboxActions(alert);
  }

  function isMemdaSession(card) {
    return isMemdaOwnedSession(card) || isNativeMemdaSession(card);
  }

  function normalizedCardType(card) {
    return String(card?.session_type || card?.sessionType || card?.runtime_type || card?.runtimeType || card?.type || '')
      .trim()
      .toLowerCase()
      .replace(/_/g, '-');
  }

  function cardCapabilities(card) {
    return card?.agentCapabilities || card?.capabilities || {};
  }

  // Phone parity: an image attach is a CAPABILITY gate — a dsh card whose live child
  // did not advertise image prompt support refuses; a card with no capability record is unchanged.
  const MOBILE_IMAGE_ATTACH_UNAVAILABLE = 'Images are unavailable: this DeepSeek Harness agent did not advertise image prompt support.';
  function sessionImageAttachAllowed(card) { return cardCapabilities(card).input?.attachments !== false; }

  function memdaIdentityText(card) {
    return [
      card?.agent,
      card?.provider,
      card?.type,
      card?.session_type,
      card?.sessionType,
      card?.runtime_type,
      card?.runtimeType,
      card?.agentMode,
      card?.agent_mode,
      card?.agentKind,
      card?.agent_kind,
      card?.taskType,
      card?.task_type,
      card?.title,
      card?.label,
      card?.branch,
    ].filter(Boolean).join(' ').toLowerCase();
  }

  function memdaPathText(card) {
    return [
      card?.cwd,
      card?.project,
      card?.projectPath,
      card?.project_path,
      card?.worktree_path,
      card?.worktreeStatus?.worktreePath,
    ].filter(Boolean).join(' ').replace(/\\/g, '/').toLowerCase();
  }

  function hasMemdaCodingIdentity(card) {
    if (!card) return false;
    const type = normalizedCardType(card);
    const mode = String(card.agentMode || card.agent_mode || '').trim().toLowerCase();
    const taskType = String(card.taskType || card.task_type || '').trim().toLowerCase();
    const identity = memdaIdentityText(card);
    const pathText = memdaPathText(card);
    if (mode === 'coding' || taskType === 'coding') return true;
    if (type === 'memda-coding' || type === 'memda-coding') return true;
    if (/(?:memda)[-\s]?coding|\bcoding agent\b/.test(identity)) return true;
    if (/\/\.(?:memda|claude)\/worktrees\//.test(pathText)) return true;
    return false;
  }

  function hasMemdaChatIdentity(card) {
    if (!card) return false;
    const type = normalizedCardType(card);
    const mode = String(card.agentMode || card.agent_mode || '').trim().toLowerCase();
    const taskType = String(card.taskType || card.task_type || '').trim().toLowerCase();
    const identity = memdaIdentityText(card);
    if (mode === 'coding' || taskType === 'coding') return false;
    if (card.memda_chat_session === true || card.memdaChatSession === true) return true;
    if (mode === 'chat' || taskType === 'chat') return true;
    if (type === 'memda-chat' || type === 'memda-chat') return true;
    return /(?:memda)[-\s]?chat/.test(identity);
  }

  function isNativeMemdaSession(card) {
    if (!card) return false;
    if (card.native_memda_session === true || card.nativeMemdaSession === true) return true;
    const type = normalizedCardType(card);
    if (type === 'memda' || type === 'memda' || type === 'memda-chat' || type === 'memda-chat') return true;
    const agentKind = String(card.agentKind || card.agent_kind || card.taskType || card.task_type || '').toLowerCase();
    if (/memda-chat/.test(agentKind)) return true;
    const agent = String(card.agent || '').toLowerCase();
    const provider = String(card.provider || '').toLowerCase();
    const caps = cardCapabilities(card);
    const hasTerminalCapability = caps.terminalControl === true || caps.terminalInput === true || caps.canSendEscape === true;
    const looksLikeCodingAgent = /codex|claude|gemini|opencode|terminal|pty|coding/.test(`${agent} ${card.title || ''} ${agentKind}`);
    return /^(memda)$/.test(agent || provider) && !hasTerminalCapability && !looksLikeCodingAgent;
  }

  function isMemdaChatSession(card) {
    if (!card) return false;
    if (!isNativeMemdaSession(card) && !isMemdaOwnedSession(card)) return false;
    if (hasMemdaChatIdentity(card)) return true;
    if (hasMemdaCodingIdentity(card)) return false;
    if (card.native_memda_session === true || card.nativeMemdaSession === true) return true;
    const type = normalizedCardType(card);
    if (type === 'memda' || type === 'memda') return true;
    const agent = String(card.agent || '').toLowerCase();
    const provider = String(card.provider || '').toLowerCase();
    const caps = cardCapabilities(card);
    const hasTerminalCapability = caps.terminalControl === true || caps.terminalInput === true || caps.canSendEscape === true;
    const looksLikeCodingAgent = /codex|claude|gemini|opencode|terminal|pty|coding/.test(memdaIdentityText(card));
    return /^(memda)$/.test(agent || provider) && !hasTerminalCapability && !looksLikeCodingAgent;
  }

  function isMemdaOwnedSession(card) {
    if (!card) return false;
    if (card.memda_owned === true || card.memdaOwned === true) return true;
    if (isNativeMemdaSession(card)) return true;
    const kind = `${card.agent || ''} ${card.provider || ''} ${card.type || ''} ${card.agentKind || ''} ${card.taskType || ''} ${card.title || ''} ${card.branch || ''} ${card.cwd || ''} ${card.project || ''}`;
    if (/memda/i.test(`${card.provider || ''} ${card.agentKind || ''} ${card.taskType || ''}`)) return true;
    if (/(?:memda)[-\s]?coding/i.test(kind)) return true;
    if (card.memda_model_id || card.memda_model_provider) return true;
    return false;
  }

  function isMemdaCodingSession(card) {
    if (!card || !isMemdaOwnedSession(card)) return false;
    const caps = cardCapabilities(card);
    if (caps.structuredTranscript === false && caps.terminalInput === false && caps.review === false) return false;
    return true;
  }

  function terminalControlCapability(card) {
    const caps = card?.capabilities || card?.agentCapabilities || {};
    if (caps.terminalControl === true || caps.terminalInput === true || caps.canSendEscape === true) return true;
    if (caps.terminalControl === false || caps.terminalInput === false || caps.canSendEscape === false) return false;
    return null;
  }

  function isMemdaStreamControlSession(card) {
    if (!card || !isNativeMemdaSession(card)) return false;
    const caps = cardCapabilities(card);
    if (caps.canSendEscape === true || caps.streamControl === 'memda') return true;
    return false;
  }

  function isTerminalControlSession(card) {
    if (!card) return false;
    if (isNativeMemdaSession(card)) return isMemdaStreamControlSession(card);
    const explicit = terminalControlCapability(card);
    if (explicit !== null) return explicit;
    const kind = `${card.agent || ''} ${card.provider || ''} ${card.title || ''} ${card.type || ''}`;
    if (!/codex|claude|gemini|opencode|openai|anthropic|shell|terminal|pty|session/i.test(kind)) return false;
    const stateText = `${card.status || ''}`;
    return !/exited|closed|stopped/i.test(stateText);
  }

  function mobileResumeAgentType(card) {
    const values = [
      card?.agentType,
      card?.agent_type,
      card?.agent,
      card?.runtimeType,
      card?.runtime_type,
      card?.sessionType,
      card?.session_type,
      card?.provider,
      card?.modelProvider,
      card?.model_provider,
    ].map((value) => String(value || '').trim().toLowerCase()).filter(Boolean);
    for (const value of values) {
      if (/claude|anthropic/.test(value)) return 'claude';
      if (/codex|openai|gpt-|o[1345]/.test(value)) return 'codex';
      if (/gemini|google/.test(value)) return 'gemini';
      if (/cursor/.test(value)) return 'cursor';
      // DeepSeek Harness (dsh) — the phone chip must read the same agent as desktop.
      if (/deepseek|(^|[-_/])dsh($|[-_/\s])/.test(value)) return 'dsh';
    }
    return '';
  }

  function primaryAgentSession(card) {
    const agents = Array.isArray(card?.agentSessions) ? card.agentSessions : [];
    if (!agents.length) return null;
    const agentType = mobileResumeAgentType(card);
    if (agentType) {
      const matching = agents.find((agent) => mobileResumeAgentType(agent) === agentType);
      if (matching) return matching;
    }
    return agents[0] || null;
  }

  function isActiveCtmRuntimeSession(card) {
    if (!card || card._placeholder || card._fromSearchResult || card._fromCachedSnapshot) return false;
    if (card.activeCtmSession === true || card.active_ctm_session === true) return true;
    if (card.runtimeActive === true || card.runtime_active === true) return true;
    const id = String(card.id || card.sessionId || '').trim();
    if (!id || !state.sessionsLoaded) return false;
    const current = findSession(id);
    return !!current && current === card;
  }

  function detailStatusDisplay(card) {
    const lifecycle = String(card?.lifecycleState || card?.lifecycle_state || '').toLowerCase();
    if (lifecycle === 'deferred' || lifecycle === 'parked' || lifecycle === 'exited') return { text: lifecycle, className: `state-chip ${lifecycle}` };
    if (card?.restoreDeferred === true || card?.restore_deferred === true) return { text: 'deferred', className: 'state-chip deferred' };
    if (card?.dismissedToIdle || card?.dismissedToReady || card?.attentionDismissedActive || card?.attention_dismissed_active) {
      return { text: 'Idle', className: 'state-chip verdict idle' };
    }
    const pill = verdictPillForCard(card) || { text: 'Idle', cls: 'idle' };
    return { text: pill.text, className: `state-chip verdict ${pill.cls}` };
  }

  // A deferred placeholder is a session the Mac kept across a restart but has not yet
  // given a live terminal (no PTY). The server now reports this truthfully via
  // restoreDeferred so the phone can offer to activate (revive) it in place.
  function isDeferredRestoreSession(card) {
    if (!card || card._placeholder || card._fromSearchResult || card._fromCachedSnapshot) return false;
    if (isNativeMemdaSession(card)) return false;
    return card.restoreDeferred === true || card.restore_deferred === true;
  }

  // The wake-status implementations live in public/m/wake-status.js
  // (window.CTMWakeStatus, loaded before this file); these wrappers pass this file's state, DOM and helpers in.
  const wakeControlDeps = () => ({ $, esc, compactPath, phonePolicy, state, isNativeMemdaSession, isDeferredRestoreSession, isActiveCtmRuntimeSession, cardBucket, normalizedSessionState, cardCapabilities, mobileResumeAgentType, primaryAgentSession, detailTitleText, statusManuallyDismissibleCard, phoneSessionIsLive, refresh: scheduleRefresh, status: setControlStatus, labelInputs: (card) => ({ facts: phoneMachineFacts(card), rows: [...(Array.isArray(state.machines) ? state.machines : []), ...(Array.isArray(state.standupMachines) ? state.standupMachines : [])], selfName: phoneSelfOriginRow().displayName, shortBoxLabel: (instanceId) => globalThis.CTMBoxFilter?.shortBoxLabel?.(instanceId) }) });
  const computerLabel = (card) => CTMWakeStatus.computerLabel(card, wakeControlDeps());
  // The machine every send/queue/delivery status names — CTMWakeStatus.computerName through the wake deps, the hub's own name for "through <hub>", and whether the session runs on the hub; no card → box ''; a cache-restored card (_fromCachedSnapshot) whose machine the whitelist dropped is UNKNOWN → box '' and local:false, so the copy uses the no-name form and never names the hub.
  function deliveryTarget(sessionId) { const id = String(sessionId || ''); const card = (state.activeSession && String(state.activeSession.id || '') === id) ? state.activeSession : findSession(id); const machineKnown = !(card && card._fromCachedSnapshot === true && !phoneMachineFacts(card).machine); return { box: card && machineKnown ? (CTMWakeStatus.computerName(card, wakeControlDeps()) || '') : '', hub: phoneSelfOriginRow().displayName || '', local: card ? (machineKnown && !phoneMachineFacts(card).machine) : true }; }
  const deliveryCopy = (stage, target, opts) => window.CTMDeliveryStatusCopy.line(stage, target, opts); // Call sites hold no sentence — public/m/delivery-status-copy.js owns them all
  function detailActivateTarget(card) { return CTMWakeStatus.detailActivateTarget(card, wakeControlDeps()); }
  function detailResumeTarget(card) { return CTMWakeStatus.detailResumeTarget(card, wakeControlDeps()); }
  function renderDetailControls(card) { return CTMWakeStatus.renderDetailControls(card, wakeControlDeps()); }

  function stripToolTokensForClassification(text) {
    return String(text || '').replace(/\[Tool(?: result)?:\s*[^\]]+\]/g, '').trim();
  }

  function isMobilePromptBoundaryMessage(item) {
    const normalized = normalizeMobileReviewMessage(item);
    if (!normalized || mobileReviewRole(normalized) !== 'user') return false;
    const text = messageText(normalized).trim();
    if (!text || shouldSuppressTimelineMessage(normalized, text)) return false;
    if (window.MR?.classifyMessage) {
      const stripped = stripToolTokensForClassification(text);
      const isToolOnly = stripped.length === 0 && /\[Tool: /.test(text);
      const msgType = window.MR.classifyMessage(normalized, stripped, isToolOnly);
      return msgType === 'key' || msgType === 'command';
    }
    return true;
  }

  function firstRenderableTimelineMessageIndex(messages) {
    for (let index = 0; index < (messages || []).length; index += 1) {
      const normalized = normalizeMobileReviewMessage(messages[index]);
      if (!normalized) continue;
      if (shouldSuppressTimelineMessage(normalized, messageText(normalized))) continue;
      return index;
    }
    return -1;
  }

  function lastPromptBoundaryIndex(messages) {
    for (let index = (messages || []).length - 1; index >= 0; index -= 1) {
      if (isMobilePromptBoundaryMessage(messages[index])) return index;
    }
    return -1;
  }

  function pageNeedsTurnAnchor(messages, page) {
    if (!page?.hasMore || !(messages || []).length) return false;
    if ((messages || []).some(isMobilePromptBoundaryMessage)) return false;
    const firstRenderable = firstRenderableTimelineMessageIndex(messages);
    if (firstRenderable < 0) return true;
    return !isMobilePromptBoundaryMessage(messages[firstRenderable]);
  }

  async function loadMessagesOnce(card, opts = {}) {
    const lease = opts.lease || mobilePrivateLease;
    if (!mobilePrivateReady || !privateLeaseCurrent(lease)) return;
    const box = activeTimelineBox();
    const background = !!opts.background;
    if (!background && state.activeSession?.id === card.id && !state.detail.messages.length && !hasTimelineContent(box)) {
      box.innerHTML = card._placeholder
        ? '<div class="empty-state">Loading session context. You can still type and send a prompt.</div>'
        : '<div class="empty-state">Loading conversation...</div>';
    }
    try {
      const raw = await loadSessionMessagesWindow(card, { ...opts, lease });
      if (!privateLeaseCurrent(lease) || state.activeSession?.id !== card.id) return;
      if (raw.notModified) { state.detail.etag = raw.etag || state.detail.etag; state.detail.verified = true; setTranscriptFreshness('verified'); return 'not-modified'; } // A 304 touches NOTHING on screen — no row is replaced, the marker just clears
      const page = raw.page;
      const messages = raw.messages;
      const windowSig = detailMessageWindowSignature(detailMessageWindowParams(0, opts.paginationMode === 'messages' ? 'messages' : 'turns'));
      // A 200 whose ETag is the one we already hold FOR THIS WINDOW is the server confirming
      // nothing changed. A `fresh` read always sends nocache=1 and so can never answer 304; without this it
      // would repaint identical rows. Treated exactly like a 304: nothing is rendered, verified is re-armed.
      if (raw.etag && raw.etag === state.detail.etag && state.detail.windowSig === windowSig) {
        state.detail.verified = true;
        setTranscriptFreshness('verified');
        return 'not-modified';
      }
      if (page) {
        state.detail.history = {
          ...state.detail.history,
          hasMore: page.hasMore,
          nextOffset: page.nextOffset,
          error: '',
          refusal: null, // A successful read clears any machine-refusal notice (the live transcript is back)
          budget: page.conversationBudget,
        };
      }
      renderMessages(messages, { forceBottom: opts.forceBottom !== false, etag: raw.etag || null, windowSig });
      state.detail.etag = raw.etag || null; // A validated 200 re-arms the in-memory validator; a `syncing` page carries no ETag, so it is applied but leaves the content UNVERIFIED — the marker stays "checking"
      state.detail.windowSig = raw.etag ? windowSig : '';
      state.detail.verified = !!raw.etag;
      if (state.detail.verified) setTranscriptFreshness('verified'); // any refresh that proved the rows current — 304, equal-ETag 200, or a validated 200 — clears a 'failed'/'checking' marker
      seedPromptHistoryFromTimeline();
      if (!background) warmPromptHistory(card).catch(() => {});
      return 'updated';
    } catch (err) {
      if (!privateLeaseCurrent(lease) || state.activeSession?.id !== card.id) return;
      if (detailTranscriptRetry.noteFailure(card.id, err) === 'retry') { // A transient read failure paints nothing red and registers ONE re-run; a second transient failure (or any non-transient one) falls through to the notice below — there is never a third read
        if (!state.detail.messages.length && !state.detail.liveTail && !hasTimelineContent(box)) {
          box.innerHTML = `<div class="empty-state">${esc(MOBILE_TRANSIENT_AUTH_EMPTY_MESSAGE)}</div>`;
        } setTranscriptFreshness('checking'); return 'pending'; // The pill shows 'checking' while the re-run is pending
      }
      if (state.detail.messages.length || state.detail.liveTail || hasTimelineContent(box)) { // Over existing rows ONE notice with a button (never a bare prepended div); an identity pause gets its own copy + "Check again", and the next re-render drops it
        window.CTMMobileTranscriptRetry.prependDetailNotice(box, err, esc);
      } else {
        // A plain background read failure paints
        // NOTHING — no red `timeline-history-error`, no raw `HTTP <n>`, no Retry. The transcript falls
        // through to the neutral "No transcript is available yet." empty state, the console is the
        // trace, and the phone's pull-to-refresh (or the next return) re-reads. A MACHINE REFUSAL (the
        // box is unreachable/restarting) is a transport fact, not read noise — it still paints it.
        const refusal = window.CTMSessionUnreachable?.noticeOf?.(err) || null;
        state.detail.history.error = refusal
          ? (err?.name === 'AbortError' || err?.name === 'TimeoutError' ? 'Conversation loading timed out.' : (err.message || 'Could not load conversation.'))
          : '';
        state.detail.history.refusal = refusal;
        if (!refusal && typeof console !== 'undefined' && typeof console.debug === 'function') console.debug('[transcript] session read failed', { code: String(err?.code || ''), status: Number(err?.status) || 0 });
        renderUnifiedTimeline({ forceBottom: false });
      }
      return 'error';
    }
  }

  function loadMessages(card, opts = {}) {
    const lease = mobilePrivateLease;
    if (!mobilePrivateReady || !privateLeaseCurrent(lease)) return Promise.resolve();
    if (state.detail.refreshInFlight && detailRefreshLease === lease) {
      // Remember WHICH replay the coalesced caller wants. A fresh caller must not trust the cache,
      // so it upgrades the pending replay to 'fresh'; a background caller only asks for a conditional one,
      // so a 304 can satisfy it instead of forcing a full 200 + re-render.
      if (opts.fresh) state.detail.refreshPending = 'fresh';
      else if (opts.background && state.detail.refreshPending !== 'fresh') state.detail.refreshPending = 'conditional';
      return state.detail.refreshInFlight;
    }
    const sessionId = card.id;
    if (state.detail.requestController) state.detail.requestController.abort();
    const controller = new AbortController();
    state.detail.requestController = controller;
    const promise = loadMessagesOnce(card, { ...opts, lease, signal: controller.signal }).finally(() => {
      if (!privateLeaseCurrent(lease) || detailRefreshOperation !== promise || state.detail.sessionId !== sessionId) return;
      state.detail.refreshInFlight = null;
      state.detail.requestController = null;
      if (!state.detail.refreshPending || state.activeSession?.id !== sessionId || !isDetailOpen()) return;
      const replayFresh = state.detail.refreshPending === 'fresh'; // Only a coalesced FRESH caller forces an unconditional 200; a background coalesce replays as a conditional read that a 304 can satisfy
      state.detail.refreshPending = false;
      const box = activeTimelineBox();
      loadMessages(state.activeSession, { background: true, fresh: replayFresh, forceBottom: isNearTimelineBottom(box) }).catch(() => {});
    });
    state.detail.refreshInFlight = promise; detailRefreshLease = lease; detailRefreshOperation = promise;
    return promise;
  }

  async function loadOlderDetailMessages() {
    const lease = mobilePrivateLease;
    if (!mobilePrivateReady || !privateLeaseCurrent(lease)) return;
    const card = state.activeSession;
    const history = state.detail.history;
    if (!card || history.loadingOlder || !history.hasMore) return;
    history.loadingOlder = true;
    history.error = '';
    renderUnifiedTimeline({ forceBottom: false });
    try {
      const { page } = await fetchSessionMessagesPage(card, history.nextOffset, '', 'turns', null, lease); // This read carries no validator, so it can never answer 304
      if (!privateLeaseCurrent(lease) || state.activeSession?.id !== card.id || !page) return;
      history.hasMore = page.hasMore;
      history.nextOffset = page.nextOffset;
      history.budget = page.conversationBudget || history.budget;
      renderMessages((page.messages || []).concat(state.detail.messages), { forceBottom: false, preferOlder: true });
    } catch (err) {
      if (!privateLeaseCurrent(lease)) return;
      history.error = err?.name === 'AbortError' || err?.name === 'TimeoutError'
        ? 'Earlier messages took too long to load.'
        : (err.message || 'Could not load earlier messages.');
    } finally {
      if (!privateLeaseCurrent(lease)) return;
      history.loadingOlder = false;
      if (state.activeSession?.id === card.id) renderUnifiedTimeline({ forceBottom: false });
    }
  }

  async function loadHiddenDetailActivity() {
    const lease = mobilePrivateLease;
    if (!mobilePrivateReady || !privateLeaseCurrent(lease)) return;
    const card = state.activeSession;
    const history = state.detail.history;
    const detail = history.budget?.detail;
    if (!card || history.loadingActivity || !detail) return;
    const offset = Number(history.activityOffset ?? detail.offset ?? 0);
    const endOffset = Number(detail.endOffset ?? offset);
    if (offset >= endOffset) return;
    history.loadingActivity = true;
    renderUnifiedTimeline({ forceBottom: false });
    try {
      const { page } = await fetchSessionMessagesPage(card, offset, '', 'messages', null, lease); // This read carries no validator, so it can never answer 304
      if (!privateLeaseCurrent(lease) || state.activeSession?.id !== card.id || !page) return;
      history.activityOffset = Math.min(endOffset, Number(page.nextOffset || offset));
      renderMessages(state.detail.messages.concat(page.messages || []), { forceBottom: false });
    } catch (err) {
      if (!privateLeaseCurrent(lease)) return;
      history.error = err.message || 'Could not load hidden activity.';
    } finally {
      if (!privateLeaseCurrent(lease)) return;
      history.loadingActivity = false;
      if (state.activeSession?.id === card.id) renderUnifiedTimeline({ forceBottom: false });
    }
  }

  function scheduleDetailMessageRefresh(reason = 'update', delayMs = 700) {
    const lease = mobilePrivateLease;
    // No /api/session/messages refetch while hidden.
    if (!mobilePrivateReady || !privateLeaseCurrent(lease) || !state.activeSession || !isDetailOpen() || document.visibilityState !== 'visible') return false;
    if (state.detail.refreshTimer) clearTimeout(state.detail.refreshTimer);
    const sessionId = state.activeSession.id;
    const timer = setTimeout(() => {
      if (!privateLeaseCurrent(lease) || state.detail.refreshTimer !== timer) return;
      state.detail.refreshTimer = null;
      if (!state.activeSession || state.activeSession.id !== sessionId || !isDetailOpen() || document.visibilityState !== 'visible') return;
      const box = activeTimelineBox();
      const forceBottom = isNearTimelineBottom(box);
      const card = state.activeSession;
      loadMessages(card, {
        background: true,
        fresh: reason === 'terminal-tail' || reason === 'status' || String(reason || '').startsWith('memda-'),
        forceBottom,
      }).catch(() => {});
    }, Math.max(100, Number(delayMs) || 700));
    state.detail.refreshTimer = timer;
    return true;
  }

  function resetDetailTimeline(sessionId) {
    clearChoiceStillWaitingTimer();
    if (state.detail?.refreshTimer) clearTimeout(state.detail.refreshTimer);
    state.detail?.requestController?.abort();
    state.detail = {
      sessionId,
      messages: [],
      messageIndexByKey: new Map(),
      messageIndexBySemanticKey: new Map(),
      liveTail: null,
      choiceAction: emptyChoiceAction(),
      freeTextAnswer: null,
      memdaActivity: null,
      memdaActivityLog: [],
      viewMode: 'conversation',
      refreshTimer: null,
      refreshInFlight: null,
      refreshPending: false,
      requestController: null,
      history: { hasMore: false, nextOffset: 0, loadingOlder: false, error: '', budget: null },
      etag: null, windowSig: '', verified: false, // A new (or closed) session holds no validator
    };
    syncFreeTextAnswerHint();
    updateDetailTimelineModeButton();
    setTranscriptFreshness('verified'); // a NEW (or closed) session's view starts with NO marker — a 'failed'/'checking' left over from session A must never paint over session B. openDetail sets 'checking' in the SAME task as its cache paint, so no frame shows a restored cache with the marker hidden.
  }

  function activeTimelineExpansionSessionId() {
    return String(state.detail?.sessionId || state.activeSession?.id || '');
  }

  function timelineTurnExpansionSet(sessionId = activeTimelineExpansionSessionId()) {
    if (!sessionId) return null;
    if (!state.expandedTimelineTurnsBySession.has(sessionId)) {
      state.expandedTimelineTurnsBySession.set(sessionId, new Set());
    }
    return state.expandedTimelineTurnsBySession.get(sessionId);
  }

  function finalSummaryAutoExpandedSet(sessionId = activeTimelineExpansionSessionId()) {
    if (!sessionId) return null;
    if (!state.autoExpandedFinalSummaryTurnsBySession.has(sessionId)) {
      state.autoExpandedFinalSummaryTurnsBySession.set(sessionId, new Set());
    }
    return state.autoExpandedFinalSummaryTurnsBySession.get(sessionId);
  }

  function shouldAutoExpandFinalSummaryTurn(key) {
    if (!key) return false;
    const set = finalSummaryAutoExpandedSet();
    if (!set || set.has(key)) return false;
    set.add(key); return true;
  }
  function isTimelineTurnExpanded(key) {
    return !!key && !!timelineTurnExpansionSet()?.has(key);
  }
  function rememberTimelineTurnExpanded(key, expanded) {
    if (!key) return;
    const set = timelineTurnExpansionSet();
    if (!set) return;
    if (expanded) set.add(key); else set.delete(key);
  }
  function renderMessages(messages, opts = {}) {
    const pendingLiveMessages = state.detail.messages.slice();
    state.detail.messages = [];
    state.detail.messageIndexByKey = new Map();
    state.detail.messageIndexBySemanticKey = new Map();
    for (const message of messages || []) absorbTimelineMessage(message, { deferSort: true });
    for (const message of pendingLiveMessages) {
      if (message?._fromDetailCache) continue;
      if (isOptimisticPhoneTimelineMessage(message) && durableTimelineCoversPhonePrompt(messageText(message))) continue;
      absorbTimelineMessage(message, { deferSort: true });
    }
    sortAndReindexTimelineMessages();
    if (state.detail.messages.length > MOBILE_DETAIL_RENDER_MAX_MESSAGES) {
      if (opts.preferOlder) {
        const olderCount = Math.floor(MOBILE_DETAIL_RENDER_MAX_MESSAGES / 2);
        state.detail.messages = state.detail.messages.slice(0, olderCount)
          .concat(state.detail.messages.slice(-(MOBILE_DETAIL_RENDER_MAX_MESSAGES - olderCount)));
      } else {
        const firstPrompt = state.detail.messages.find(isMobilePromptBoundaryMessage);
        state.detail.messages = state.detail.messages.slice(-(MOBILE_DETAIL_RENDER_MAX_MESSAGES - (firstPrompt ? 1 : 0)));
        if (firstPrompt && !state.detail.messages.includes(firstPrompt)) state.detail.messages.unshift(firstPrompt);
      }
      sortAndReindexTimelineMessages();
    }
    seedPromptHistoryFromTimeline();
    renderUnifiedTimeline({ forceBottom: opts.forceBottom !== false });
    // The v2 entry carries the validator + window of the page that produced these rows; rows that did NOT come from a validated page persist with etag:null (nothing to revalidate with).
    if (opts.persist !== false && state.activeSession?.id) persistDetailTimelineSnapshot(state.activeSession.id, state.detail.messages, { etag: opts.etag || null, windowSig: opts.windowSig || '' });
  }

  function appendStreamEvent(evt) {
    if (absorbTimelineMessage(evt, { event: true })) { seedPromptHistoryFromTimeline(); renderUnifiedTimeline(); }
  }
  function memdaProgressLabel(event) {
    if (!event || typeof event !== 'object') return '';
    const type = String(event.type || '').replace(/_/g, ' ');
    if (event.type === 'thinking') return 'Memda is thinking';
    if (event.type === 'cancelled') return 'Memda stopped';
    const summary = String(event.summary || event.message || event.error || '').trim();
    const tool = String(event.tool || event.name || event.skill || '').trim();
    if (summary && tool) return `${tool}: ${summary}`;
    if (summary) return summary;
    if (tool) return `${tool} ${type || 'activity'}`.trim();
    return type ? `Memda ${type}` : '';
  }

  function memdaTranscriptAppendLabel(msg) {
    const recordType = String(msg?.recordType || '').toLowerCase();
    const partType = String(msg?.partType || '').toLowerCase();
    if (recordType === 'user') return 'Memda received the prompt';
    if (recordType === 'assistant') return 'Memda saved a response';
    if (recordType !== 'memda_part') return '';
    if (partType === 'thinking') return 'Memda is thinking';
    if (partType === 'tool_call') return 'Memda started a tool';
    if (partType === 'tool_result' || partType === 'tool_done') return 'Memda recorded tool output';
    if (partType === 'skill_loaded') return 'Memda loaded a skill';
    if (partType === 'skill_load_failed') return 'Memda could not load a skill';
    if (partType === 'error' || partType === 'runtime_error') return 'Memda recorded an error';
    if (partType === 'cancelled') return 'Memda stopped';
    return partType ? `Memda ${partType.replace(/_/g, ' ')}` : '';
  }

  function resetMemdaActivity() {
    state.detail.memdaActivity = null;
    state.detail.memdaActivityLog = [];
  }

  function rememberMemdaActivity(label, type = 'activity', timestamp = Date.now()) {
    const clean = String(label || '').trim();
    if (!clean) return null;
    const activity = {
      label: clean,
      type: type || 'activity',
      timestamp: timestamp || Date.now(),
    };
    state.detail.memdaActivity = activity;
    const previous = Array.isArray(state.detail.memdaActivityLog) ? state.detail.memdaActivityLog : [];
    const deduped = previous.filter((item) => String(item?.label || '') !== clean);
    state.detail.memdaActivityLog = deduped.concat(activity).slice(-MEMDA_ACTIVITY_LOG_LIMIT);
    return activity;
  }

  function memdaHistoryHasOpenPrompt(messages) {
    for (let index = (messages || []).length - 1; index >= 0; index -= 1) {
      const item = messages[index];
      const role = mobileReviewRole(item);
      if (role === 'assistant' || role === 'summary') return false;
      if (role === 'system') {
        const text = messageText(item);
        if (/^\[Memda (?:error|aborted|cancelled)\]/i.test(text)) return false;
        continue;
      }
      if (role === 'user') return true;
    }
    return false;
  }

  function handleMemdaTranscriptAppendMessage(msg) {
    const recordType = String(msg?.recordType || '').toLowerCase();
    const partType = String(msg?.partType || '').toLowerCase();
    if (recordType === 'user') resetMemdaActivity();
    const label = memdaTranscriptAppendLabel(msg);
    if (label && recordType !== 'assistant') rememberMemdaActivity(label, partType || recordType || 'activity', msg.timestamp || Date.now());
    if (recordType === 'assistant' || partType === 'error' || partType === 'cancelled') {
      resetMemdaActivity();
    }
    renderUnifiedTimeline();
    const delay = recordType === 'assistant' || partType === 'error' || partType === 'cancelled' ? 150 : 450;
    scheduleDetailMessageRefresh('memda-transcript-append', delay);
  }

  function handleMemdaSessionMessage(msg) {
    if (msg.type === 'memda-model') {
      const provider = providerKey(msg.model_provider || msg.provider || '');
      const item = msg.model_id
        ? {
          id: String(msg.model_registry_id || msg.modelRegistryId || '').trim(),
          modelId: String(msg.model_id || '').trim(),
          label: modelDisplayLabel(msg.model_id),
          provider,
          providerId: String(msg.model_provider_id || msg.modelProviderId || '').trim(),
          providerLabel: providerLabel(provider) || 'Provider',
        }
        : null;
      applyMemdaModelLocally(msg.id || msg.sessionId, item);
      renderModelPickerSheet();
      return;
    }
    if (msg.type === 'memda-history') {
      if (!memdaHistoryHasOpenPrompt(msg.messages)) resetMemdaActivity();
      renderMessages(Array.isArray(msg.messages) ? msg.messages : []);
      return;
    }
    if (msg.type === 'memda-user') {
      resetMemdaActivity();
      const text = msg.content || msg.text || '';
      const normalized = normalizeCompareText(text);
      const alreadyVisible = !!normalized && state.detail.messages.slice(-6).some((item) => {
        const role = mobileReviewRole(item);
        return role === 'user' && normalizeCompareText(messageText(item)) === normalized;
      });
      if (alreadyVisible) return;
      appendStreamEvent({
        role: 'user',
        text,
        timestamp: msg.timestamp || new Date().toISOString(),
        uuid: msg.uuid || `memda-user-${Date.now()}`,
      });
      return;
    }
    if (msg.type === 'memda-response') {
      resetMemdaActivity();
      appendStreamEvent({
        role: 'assistant',
        text: msg.content || msg.text || '',
        timestamp: msg.timestamp || new Date().toISOString(),
        uuid: msg.uuid || `memda-response-${Date.now()}`,
        agentLabel: 'Memda',
      });
      return;
    }
    if (msg.type === 'memda-error') {
      resetMemdaActivity();
      appendStreamEvent({
        role: 'system',
        text: msg.error || msg.message || 'Memda chat failed.',
        timestamp: new Date().toISOString(),
        uuid: `memda-error-${Date.now()}`,
        metadata: { providerError: msg.providerError || null, code: msg.code || null },
      });
      setComposerStatus(msg.error || 'Memda chat failed.', 'error');
      return;
    }
    if (msg.type === 'memda-transcript-append') {
      handleMemdaTranscriptAppendMessage(msg);
      return;
    }
    if (msg.type === 'memda-progress') {
      if (msg.event?.type === 'turn_event' && window.MemdaTurnEventReducer?.adoptTurnEvent) {
        try {
          state.detail.turnLedgerProjection = window.MemdaTurnEventReducer.adoptTurnEvent(
            state.detail.turnLedgerProjection || null, { event: msg.event.event, snapshot: msg.event.snapshot },
          );
          if (state.detail.turnLedgerProjection.terminal) {
            resetMemdaActivity();
            scheduleDetailMessageRefresh('turn-ledger-terminal', 0);
          }
          renderUnifiedTimeline();
        } catch (error) {
          state.detail.turnLedgerProjection = null;
          scheduleDetailMessageRefresh('turn-ledger-resync', 0);
        }
        return;
      }
      const label = memdaProgressLabel(msg.event);
      if (label) rememberMemdaActivity(label, msg.event?.type || 'activity', Date.now());
      else state.detail.memdaActivity = null;
      renderUnifiedTimeline();
    }
  }

  function updateLiveTail(msg) {
    const text = String(msg.text || '').trim();
    state.detail.liveTail = text ? {
      text,
      rows: Array.isArray(msg.rows) ? msg.rows : null,
      seq: Number(msg.seq || 0),
      timestamp: msg.timestamp || Date.now(),
      reason: msg.reason || 'output',
      // Parsed by the server (lib/terminal-tail-payload.js); the phone renders them and parses nothing.
      choice: msg.choice && typeof msg.choice === 'object' ? msg.choice : null,
      composer: msg.composer && typeof msg.composer === 'object' ? msg.composer : null,
    } : null;
    reconcileChoiceStateWithTail(state.detail.liveTail);
    renderUnifiedTimeline();
    if (state.activeSession) renderDetailAlert(state.activeSession);
  }

  function normalizeTimelineCompareText(text) {
    const raw = String(text || '');
    if (window.MR?.stripImageAttachmentMetadata) return window.MR.stripImageAttachmentMetadata(raw);
    return raw
      .replace(/\[(Image #\d+)\s*:\s*("((?:\\.|[^"])*)"|'((?:\\.|[^'])*)'|([^\]]+))\]/gi, (_full, label) => '[' + String(label || '').replace(/^\[|\]$/g, '') + ']')
      .replace(/[ \t]*\[(Attached images?)\s*:\s*[^\]]+\][ \t]*/gi, ' ')
      .trim();
  }

  function normalizeCompareText(text) {
    return normalizeTimelineCompareText(text).replace(/\s+/g, ' ').trim();
  }

  function isOptimisticPhoneTimelineMessage(item) {
    const data = item?.data || {};
    const id = String(
      item?.uuid || data.uuid || item?.eventId || data.eventId || item?.parentUuid || data.parentUuid || ''
    );
    return /^phone-(?:queued|sent|outbox|submission)-/.test(id);
  }

  function durableTranscriptMessages(messages = []) {
    return (Array.isArray(messages) ? messages : []).filter((item) => !isOptimisticPhoneTimelineMessage(item));
  }

  function isProviderGeneratedUserContext(text) {
    const cleaned = String(text || '').trim();
    if (!cleaned) return false;
    // The ONE pattern source — the shared global public/js/core/provider-user-context-patterns.js
    // publishes (index.html loads it before this script). Read at CALL time and defensively: a shell
    // booted without it classifies on an EMPTY list, so an ordinary prompt is never hidden by a throw.
    const shared = typeof window !== 'undefined' ? window.ProviderUserContextPatterns : null;
    const patterns = shared && Array.isArray(shared.PROVIDER_GENERATED_USER_CONTEXT_PATTERNS)
      ? shared.PROVIDER_GENERATED_USER_CONTEXT_PATTERNS : [];
    if (shared && shared.TURN_ABORTED_PATTERN && shared.TURN_ABORTED_PATTERN.test(cleaned)) return true;
    return [cleaned, window.PastedContent?.soleBody?.(cleaned)].some((t) => t != null && patterns.some((pattern) => pattern.test(t))); // A row that is exactly ONE paste block is the ENVELOPE — its sole body is tested too
  }

  function shouldSuppressTimelineMessage(item, text = messageText(item)) {
    const role = mobileReviewRole(item);
    if (role !== 'user') return false;
    return isProviderGeneratedUserContext(text);
  }

  function timelineMessageKey(item) {
    const data = item?.data || {};
    const stable = item?.eventId || data.eventId || item?.parentUuid || data.parentUuid || item?.uuid || data.uuid;
    if (stable) return `stable:${stable}`;
    const text = normalizeCompareText(messageText(item)).slice(0, 180);
    if (!text) return '';
    const kind = item?.role || item?.eventType || item?.type || data.type || 'message';
    const ts = item?.timestamp || item?.created_at || item?.createdAt || item?.time || item?.ts || '';
    return `content:${kind}:${ts}:${text}`;
  }

  function timelineTimestampRaw(item) {
    if (!item || typeof item !== 'object') return item;
    for (const key of ['timestamp', 'created_at', 'createdAt', 'time', 'ts']) {
      if (item[key] != null && item[key] !== '') return item[key];
    }
    const data = item.data && typeof item.data === 'object' ? item.data : null;
    if (data) {
      for (const key of ['timestamp', 'created_at', 'createdAt', 'time', 'ts']) {
        if (data[key] != null && data[key] !== '') return data[key];
      }
    }
    return '';
  }

  function normalizeEpochMs(value) {
    if (!Number.isFinite(value) || value <= 0) return null;
    if (value >= 1_000_000_000 && value < 10_000_000_000) return value * 1000;
    return value;
  }

  function timelineTimestampMs(item) {
    const raw = timelineTimestampRaw(item);
    if (typeof raw === 'number') return normalizeEpochMs(raw);
    const text = String(raw || '').trim();
    if (!text) return null;
    if (/^[+-]?\d+(?:\.\d+)?$/.test(text)) {
      const numeric = normalizeEpochMs(Number(text));
      if (numeric != null) return numeric;
    }
    const parsed = Date.parse(text);
    return Number.isFinite(parsed) ? parsed : null;
  }

  function timelineSequenceValue(item) {
    if (!item || typeof item !== 'object') return null;
    for (const key of ['message_index', 'messageIndex', 'index', 'seq', 'sequence', '_sourceLine']) {
      const numeric = Number(item[key]);
      if (Number.isFinite(numeric)) return numeric;
    }
    const data = item.data && typeof item.data === 'object' ? item.data : null;
    if (data) {
      for (const key of ['message_index', 'messageIndex', 'index', 'seq', 'sequence']) {
        const numeric = Number(data[key]);
        if (Number.isFinite(numeric)) return numeric;
      }
    }
    return null;
  }

  function compareTimelineMessages(a, b) {
    const ams = timelineTimestampMs(a);
    const bms = timelineTimestampMs(b);
    if (ams != null && bms != null && ams !== bms) return ams - bms;
    if (ams != null && bms == null) return -1;
    if (ams == null && bms != null) return 1;
    const aSeq = timelineSequenceValue(a);
    const bSeq = timelineSequenceValue(b);
    if (aSeq != null && bSeq != null && aSeq !== bSeq) return aSeq - bSeq;
    if (aSeq != null && bSeq == null) return -1;
    if (aSeq == null && bSeq != null) return 1;
    return 0;
  }

  function sortTimelineMessageArray(messages) {
    return (Array.isArray(messages) ? messages : [])
      .map((message, index) => ({ message, index }))
      .sort((a, b) => compareTimelineMessages(a.message, b.message) || a.index - b.index)
      .map((entry) => entry.message);
  }

  function rebuildTimelineMessageIndexes() {
    state.detail.messageIndexByKey = new Map();
    state.detail.messageIndexBySemanticKey = new Map();
    state.detail.messages.forEach((message, index) => rememberTimelineMessageIndexes(message, index));
  }

  function sortAndReindexTimelineMessages() {
    if (!Array.isArray(state.detail.messages) || state.detail.messages.length < 2) {
      rebuildTimelineMessageIndexes();
      return;
    }
    state.detail.messages = sortTimelineMessageArray(state.detail.messages);
    rebuildTimelineMessageIndexes();
  }

  function timelineMessageSemanticKey(item) {
    const role = mobileReviewRole(item);
    if (role !== 'user' && role !== 'assistant') return '';
    const text = normalizeCompareText(messageText(item)).slice(0, 500);
    if (!text) return '';
    const ts = timelineTimestampMs(item);
    if (!ts) return '';
    return `semantic:${role}:${ts}:${text}`;
  }

  function removeTimelineMessageIndexesForIndex(index) {
    const current = state.detail.messages[index];
    if (!current) return;
    const key = timelineMessageKey(current);
    const semanticKey = timelineMessageSemanticKey(current);
    if (key && state.detail.messageIndexByKey.get(key) === index) {
      state.detail.messageIndexByKey.delete(key);
    }
    if (semanticKey && state.detail.messageIndexBySemanticKey.get(semanticKey) === index) {
      state.detail.messageIndexBySemanticKey.delete(semanticKey);
    }
  }

  function rememberTimelineMessageIndexes(item, index) {
    const key = timelineMessageKey(item);
    const semanticKey = timelineMessageSemanticKey(item);
    if (key) state.detail.messageIndexByKey.set(key, index);
    if (semanticKey) state.detail.messageIndexBySemanticKey.set(semanticKey, index);
  }

  function timelineMessageExistingIndex(item) {
    const key = timelineMessageKey(item);
    if (key && state.detail.messageIndexByKey.has(key)) return state.detail.messageIndexByKey.get(key);
    const semanticKey = timelineMessageSemanticKey(item);
    if (semanticKey && state.detail.messageIndexBySemanticKey.has(semanticKey)) {
      return state.detail.messageIndexBySemanticKey.get(semanticKey);
    }
    return -1;
  }

  function absorbTimelineMessage(item, opts = {}) {
    const text = messageText(item).trim();
    if (!text) return false;
    if (shouldSuppressTimelineMessage(item, text)) return false;
    const normalized = {
      ...item,
      text: item?.text ?? item?.message ?? undefined,
    };
    if (isOptimisticPhoneTimelineMessage(normalized) && durableTimelineCoversPhonePrompt(text)) return false;
    const index = timelineMessageExistingIndex(normalized);
    if (index >= 0) {
      removeTimelineMessageIndexesForIndex(index);
      state.detail.messages[index] = { ...state.detail.messages[index], ...normalized };
      rememberTimelineMessageIndexes(state.detail.messages[index], index);
      if (!opts.deferSort) sortAndReindexTimelineMessages();
      return true;
    }
    rememberTimelineMessageIndexes(normalized, state.detail.messages.length);
    state.detail.messages.push(normalized);
    if (!opts.deferSort) sortAndReindexTimelineMessages();
    return true;
  }

  function isNearTimelineBottom(box) {
    if (!box) return true;
    return box.scrollHeight - box.scrollTop - box.clientHeight < 72;
  }

  function scrollAnchorIdentity(node) {
    if (!node || typeof node.getAttribute !== 'function') return null;
    for (const attr of ['data-open-session', 'data-home-section', 'data-mobile-turn-key', 'data-mobile-message-key']) {
      const value = node.getAttribute(attr);
      if (value) return { attr, value };
    }
    return null;
  }

  function captureScrollAnchor(scroller, selector) {
    if (!scroller || !selector || typeof scroller.querySelectorAll !== 'function') return null;
    const scrollerRect = scroller.getBoundingClientRect();
    const viewportTop = scrollerRect.top + 1;
    const viewportBottom = scrollerRect.bottom - 1;
    const candidates = Array.from(scroller.querySelectorAll(selector));
    for (const node of candidates) {
      const identity = scrollAnchorIdentity(node);
      if (!identity) continue;
      const rect = node.getBoundingClientRect();
      if (rect.height <= 0 || rect.bottom < viewportTop || rect.top > viewportBottom) continue;
      return {
        ...identity,
        offsetTop: rect.top - scrollerRect.top,
        scrollTop: scroller.scrollTop,
        scrollHeight: scroller.scrollHeight,
        bottomGap: scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight,
      };
    }
    return {
      attr: '',
      value: '',
      offsetTop: 0,
      scrollTop: scroller.scrollTop,
      scrollHeight: scroller.scrollHeight,
      bottomGap: scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight,
    };
  }

  function restoreScrollAnchor(scroller, anchor) {
    if (!scroller || !anchor) return false;
    if (anchor.attr && anchor.value) {
      const node = Array.from(scroller.querySelectorAll(`[${anchor.attr}]`))
        .find((candidate) => candidate.getAttribute(anchor.attr) === anchor.value);
      if (node) {
        const scrollerRect = scroller.getBoundingClientRect();
        const rect = node.getBoundingClientRect();
        scroller.scrollTop += rect.top - scrollerRect.top - anchor.offsetTop;
        return true;
      }
    }
    const previousScrollTop = Number(anchor.scrollTop || 0);
    const previousScrollHeight = Number(anchor.scrollHeight || 0);
    if (!anchor.attr && previousScrollTop <= 1) {
      scroller.scrollTop = 0;
      return true;
    }
    if (Number(anchor.bottomGap || 0) < 72) {
      scroller.scrollTop = scroller.scrollHeight;
      return true;
    }
    if (previousScrollHeight > 0) {
      const delta = scroller.scrollHeight - previousScrollHeight;
      scroller.scrollTop = Math.max(0, previousScrollTop + delta);
      return true;
    }
    return false;
  }

  function liveTailCoveredByMessages(text) {
    const live = normalizeCompareText(text);
    if (!live) return true;
    const recent = normalizeCompareText(state.detail.messages.slice(-5).map(messageText).join('\n'));
    if (!recent || live.length < 12) return false;
    return recent.includes(live);
  }

  function normalizedTimelineTextMatches(candidate, reference) {
    const trim = window.CTMSentEcho?.trimDanglingAttachmentToken || ((value) => value); // Drop a preview fragment cut inside the [Image #N… token — on the SUBMITTED/preview side (reference) only; a transcript text is not lossy, so trimming it could only lose evidence. Fails open: no module ⇒ identity.
    const left = normalizeCompareText(candidate), right = normalizeCompareText(trim(reference));
    if (!left || !right || Math.min(left.length, right.length) < 12) return false;
    if (left === right) return true;
    if (Math.min(left.length, right.length) < 24) return false;
    return left.includes(right) || right.includes(left);
  }

  function normalizedPhonePromptMatches(candidate, reference) {
    const left = normalizeCompareText(candidate);
    const right = normalizeCompareText(reference);
    if (!left || !right) return false;
    if (left === right) return true;
    if (Math.min(left.length, right.length) < 12) return false;
    return normalizedTimelineTextMatches(candidate, reference);
  }

  function timelineMessageMatchesPhonePrompt(item, text, options = {}) {
    if (mobileReviewRole(item) !== 'user' || !normalizedPhonePromptMatches(messageText(item), text)) return false;
    const minTimestampMs = Math.max(0, Number(options.minTimestampMs || 0) || 0);
    if (!minTimestampMs) return true;
    const itemTimestampMs = timelineTimestampMs(item);
    if (!itemTimestampMs) return false;
    const toleranceMs = Math.max(0, Number(options.timestampToleranceMs || 0) || 0);
    return itemTimestampMs + toleranceMs >= minTimestampMs;
  }

  function timelineMessagesCoverPhonePrompt(messages, text, options = {}) {
    return (messages || []).some((item) => {
      if (options.durableOnly && isOptimisticPhoneTimelineMessage(item)) return false;
      return timelineMessageMatchesPhonePrompt(item, text, options);
    });
  }

  function timelineMessageMatchesText(item, text, roles = null) {
    if (Array.isArray(roles) && !roles.includes(mobileReviewRole(item))) return false;
    return normalizedTimelineTextMatches(messageText(item), text);
  }

  function latestDurableUserMessageIndex() {
    for (let index = state.detail.messages.length - 1; index >= 0; index -= 1) {
      if (isOptimisticPhoneTimelineMessage(state.detail.messages[index])) continue;
      if (mobileReviewRole(state.detail.messages[index]) === 'user') return index;
    }
    return -1;
  }

  function durableUserPromptIndex(text) {
    for (let index = state.detail.messages.length - 1; index >= 0; index -= 1) {
      if (isOptimisticPhoneTimelineMessage(state.detail.messages[index])) continue;
      if (timelineMessageMatchesText(state.detail.messages[index], text, ['user'])) return index;
    }
    return -1;
  }

  function durableUserPromptMatch(text) {
    const index = durableUserPromptIndex(text);
    if (index < 0) return null;
    return {
      index,
      item: state.detail.messages[index],
      isLatest: index >= latestDurableUserMessageIndex(),
    };
  }

  function durableTimelineCoversMessageText(text, roles = null) {
    return state.detail.messages.some((item) => (
      !isOptimisticPhoneTimelineMessage(item) && timelineMessageMatchesText(item, text, roles)
    ));
  }

  function durableTimelineCoversPhonePrompt(text) {
    return state.detail.messages.some((item) => (
      !isOptimisticPhoneTimelineMessage(item) && timelineMessageMatchesPhonePrompt(item, text)
    ));
  }

  function cleanTerminalTail(tail) {
    const rows = cleanLiveTerminalRows(normalizeLiveTerminalRows(tail?.rows, stripAnsi(tail?.text || '')));
    return {
      rows,
      text: terminalRowsText(rows).trim(),
    };
  }

  function terminalRowsToHtml(text) { return esc(text == null ? '' : text).replace(/\r\n?/g, '\n').replace(/^\s*\n+|\n+\s*$/g, '').split(/\n\s*\n+/).filter((run) => run.trim()).map((run) => `<p>${run.replace(/\n/g, '<br>')}</p>`).join(''); } // copy-oneline: a Live-terminal body is terminal ROWS, not chat markdown -- keep every character
  function normalizedSessionState(value) {
    return String(value || '').trim().toLowerCase().replace(/[-\s]+/g, '_');
  }

  function isFinalSummarySource(value) {
    return ['task_complete', 'terminal_tail_complete'].includes(String(value || '').trim());
  }

  function isCompletedSessionForLiveTail(card) {
    const status = normalizedSessionState(card?.status);
    const action = normalizedSessionState(card?.actionLabel || card?.actionKind);
    const evidence = Array.isArray(card?.evidence) ? card.evidence.join(' ') : '';
    const evidenceText = normalizedSessionState(evidence);
    const activeStates = new Set(['running', 'needs_user', 'waiting', 'waiting_input']);
    if (['ready_review', 'completed', 'complete', 'done', 'finished', 'review'].includes(status)) return true;
    if (action === 'review' && !activeStates.has(status)) return true;
    return /\b(?:ready_review|completed|complete|done|finished)\b/.test(evidenceText);
  }

  function isActiveSessionForLiveTail(card) {
    const status = normalizedSessionState(card?.status);
    const action = normalizedSessionState(card?.actionKind || card?.actionLabel);
    const activeStates = new Set(['running', 'needs_user', 'waiting', 'waiting_input', 'active', 'processing']);
    if (card?.bucket === 'running' || card?.bucket === 'needs_you' || activeStates.has(status)) return true;
    return ['approval_needed', 'choice_needed', 'input_needed', 'needs_input', 'respond', 'approve', 'deny'].includes(action);
  }

  function messageFinalSummarySignal(item) {
    if (!item || typeof item !== 'object') return false;
    const data = item.data && typeof item.data === 'object' ? item.data : {};
    const metadata = item.metadata && typeof item.metadata === 'object' ? item.metadata : {};
    const dataMetadata = data.metadata && typeof data.metadata === 'object' ? data.metadata : {};
    if (isFinalSummarySource(metadata.finalSource) || isFinalSummarySource(dataMetadata.finalSource) || isFinalSummarySource(data.finalSource)) return true;
    const raw = normalizedSessionState(item.role || item.eventType || item.type || data.type || data.role);
    if (raw === 'summary' || raw === 'final_summary' || raw === 'task_complete' || raw === 'turn_complete') {
      return !!messageText(item).trim();
    }
    return false;
  }

  function durableTranscriptHasFinalSummary() {
    // "durable" is the SAME set the timeline draws — see durableTranscriptHasContent.
    return durableTranscriptMessages(state.detail.messages).some(messageFinalSummarySignal);
  }

  function durableTranscriptHasContent() {
    // `durableTranscriptMessages` drops the optimistic phone rows
    // (`phone-queued|sent|outbox|submission-*`). Counting those here made a phone send look like durable
    // content: the live-tail preview was suppressed by shouldHideLiveTailForDurableTranscript (8921)
    // while the display filter dropped the row itself, so the timeline fell through to the empty state
    // with the card still up on a LIVE screen.
    return durableTranscriptMessages(state.detail.messages).some((item) => !!messageText(item).trim());
  }

  function shouldHideLiveTailForDurableTranscript() {
    if (isCompletedSessionForLiveTail(state.activeSession) && durableTranscriptHasFinalSummary()) return true;
    return durableTranscriptHasContent() && !isActiveSessionForLiveTail(state.activeSession);
  }

  function rawTimelineKind(item) {
    const data = item?.data && typeof item.data === 'object' ? item.data : {};
    return normalizedSessionState(item?.role || item?.eventType || item?.type || data.type || data.role);
  }

  function explicitFinalSummarySignal(item) {
    if (!item || typeof item !== 'object') return false;
    const data = item.data && typeof item.data === 'object' ? item.data : {};
    const metadata = item.metadata && typeof item.metadata === 'object' ? item.metadata : {};
    const dataMetadata = data.metadata && typeof data.metadata === 'object' ? data.metadata : {};
    if (isFinalSummarySource(metadata.finalSource) || isFinalSummarySource(dataMetadata.finalSource) || isFinalSummarySource(data.finalSource)) return true;
    const raw = rawTimelineKind(item);
    return raw === 'final_summary' || raw === 'task_complete' || raw === 'turn_complete';
  }

  function terminalTextHasExplicitFinalSummaryLabel(text) {
    const raw = String(text || '').trim();
    if (!raw) return false;
    return /^(?:#{1,4}\s*)?(?:final\s+summary|summary)\s*[:\n]/i.test(raw);
  }

  function lastEligibleFinalSummaryIndex(messages) {
    for (let i = (messages || []).length - 1; i >= 0; i -= 1) {
      const item = messages[i];
      const text = messageText(item).trim();
      if (!text) continue;
      const role = mobileReviewRole(item);
      if (role === 'user') return -1;
      if (role === 'assistant' || role === 'summary') return i;
    }
    return -1;
  }

  function latestUserIndexBefore(messages, index) {
    for (let i = Math.min(index - 1, (messages || []).length - 1); i >= 0; i -= 1) {
      if (mobileReviewRole(messages[i]) === 'user') return i;
    }
    return -1;
  }

  function mobileFinalSummaryCandidate(messages) {
    if (!isCompletedSessionForLiveTail(state.activeSession)) return null;
    const list = messages || [];
    const lastEligible = lastEligibleFinalSummaryIndex(list);
    if (lastEligible < 0) return null;
    const item = list[lastEligible];
    const text = messageText(item).trim();
    if (!text || latestUserIndexBefore(list, lastEligible) < 0) return null;
    const explicit = explicitFinalSummarySignal(item) ||
      rawTimelineKind(item) === 'summary' ||
      terminalTextHasExplicitFinalSummaryLabel(text);
    if (!explicit) return null;
    return {
      index: lastEligible,
      key: timelineMessageKey(item),
      item,
      explicit,
    };
  }

  function enhanceMobileFinalSummaryCards(box, messages, mode, candidate) {
    if (!box || !candidate || !candidate.item) return;
    // Resolve the card's ROW by
    // identity, never by an ordinal read back off the DOM. Normal mode: `renderMobileMessage`
    // stamped the record's own `timelineMessageKey` as `data-mobile-event-key`, footed to
    // `data-mobile-message-key` by `annotateMobileMessageKeys`. Conversation mode: the renderer stamps
    // no per-row identity on a plain response row, and the candidate is by construction the LAST
    // assistant/summary record (`lastEligibleFinalSummaryIndex`), so its card is the last
    // assistant/summary response row of the grouped conversation — thought/tool cards and the prompt
    // are not `.prompt-turn-response > .review-msg`, so the child combinator is exact.
    const item = candidate.item;
    const key = timelineMessageKey(item);
    const rows = mode === 'conversation'
      ? Array.from(box.querySelectorAll('.prompt-turn-response > .review-msg')).filter((row) => / (assistant|summary) /.test(` ${row.className || ''} `)).slice(-1)
      : Array.from(box.querySelectorAll('.review-msg[data-mobile-message-key], .message-row[data-mobile-message-key]')).filter((row) => key && row.dataset.mobileMessageKey === key);
    rows.forEach((row) => {
      row.classList.add('mobile-final-summary-card');
      row.classList.remove('summary', 'collapsed');
      row.removeAttribute('onclick');
      row.setAttribute('aria-label', 'Final summary');
      const turn = row.closest('.prompt-turn');
      turn?.classList.add('has-final-summary');
      const turnKey = turn?.dataset?.mobileTurnKey || turn?.dataset?.turnId || '';
      if (turn && shouldAutoExpandFinalSummaryTurn(turnKey)) {
        if (window.MR?.setPromptTurnExpanded) window.MR.setPromptTurnExpanded(turn, true);
        else turn.classList.add('expanded');
        syncMobilePromptTurnAction(turn, true);
        rememberTimelineTurnExpanded(turnKey, true);
      }
      const header = row.querySelector('.msg-header, .message-head');
      const time = messageTime(item);
      const agent = mobileAgentLabel(item);
      if (header) {
        header.classList.add('mobile-final-summary-head');
        header.innerHTML = `
          <span class="mobile-final-summary-title">
            <span class="mobile-final-summary-kicker">Done</span>
            <span>Final summary</span>
          </span>
          <span class="mobile-final-summary-meta">
            <span>${esc(agent)}</span>
            ${time ? `<span class="message-time">${esc(time)}</span>` : ''}
          </span>
        `;
      }
      const body = row.querySelector('.msg-text, .message-body');
      if (body) {
        body.classList.add('mobile-final-summary-body');
        body.classList.remove('collapsed');
        body.style.removeProperty('display');
      }
      row.querySelectorAll('.msg-expand').forEach((button) => button.remove());
    });
  }

  function completedTerminalTailFinalTurn(tail, clean = null) {
    const cleaned = clean || cleanTerminalTail(tail);
    const cleanText = String(cleaned.text || '').trim();
    if (!cleanText) return null;
    const turns = parseLiveTerminalTurns(cleaned.rows);
    if (!turns || !turns.length) return null;
    for (let i = turns.length - 1; i >= 0; i -= 1) {
      const turn = turns[i];
      if (turn?.role !== 'assistant' || !String(turn.text || '').trim()) continue;
      for (let j = i - 1; j >= 0; j -= 1) {
        const prompt = turns[j];
        if (prompt?.role === 'user' && String(prompt.text || '').trim()) {
          return {
            text: String(turn.text || '').trim(),
            promptText: String(prompt.text || '').trim(),
          };
        }
      }
      return null;
    }
    return null;
  }

  function completedTerminalTailAssistantText(tail, clean = null) {
    return completedTerminalTailFinalTurn(tail, clean)?.text || '';
  }

  function completedLiveTailFinalMessage(tail) {
    if (visibleLiveTerminalChoiceForTail(tail)) return null;
    if (!tail?.text || !isCompletedSessionForLiveTail(state.activeSession) || durableTranscriptHasFinalSummary()) return null;
    const clean = cleanTerminalTail(tail);
    const finalTurn = completedTerminalTailFinalTurn(tail, clean);
    const text = finalTurn?.text || '';
    if (!text || text.length < 12 || liveTailCoveredByMessages(text)) return null;
    const latestUserIndex = latestDurableUserMessageIndex();
    if (latestUserIndex >= 0) {
      const promptMatch = durableUserPromptMatch(finalTurn.promptText);
      if (!promptMatch || !promptMatch.isLatest) return null;
    }
    return {
      role: 'assistant',
      type: terminalTextHasExplicitFinalSummaryLabel(text) ? 'final_summary' : 'assistant',
      text,
      timestamp: tail.timestamp || Date.now(),
      source: 'terminal-tail',
      metadata: {
        provisional: true,
        terminalTailSeq: Number(tail.seq || 0),
        ...(terminalTextHasExplicitFinalSummaryLabel(text) ? { finalSource: 'terminal_tail_complete' } : {}),
      },
    };
  }

  function terminalTailCoveredByMessages(tail, clean) {
    if (liveTailCoveredByMessages(clean?.text || '')) return true;
    const assistantText = completedTerminalTailAssistantText(tail, clean);
    return !!assistantText && liveTailCoveredByMessages(assistantText);
  }

  function terminalPromptLineText(line) {
    const text = String(line || '').trim();
    if (!text) return null;
    const glyphPrompt = text.match(/^(?:›|❯|➜|▶|▸)\s*(.*)$/);
    if (glyphPrompt) return glyphPrompt[1].trim();
    const namedPrompt = text.match(/^(?:you|user|human)\s*[:>]\s*(.+)$/i);
    if (namedPrompt) return namedPrompt[1].trim();
    return null;
  }

  // The server parses the live menu (lib/terminal-tail-payload.js) and ships it on every
  // terminal-tail frame; the phone renders it and parses no terminal text of its own. A
  // question is shown whatever the session's status or lane says.
  function visibleLiveTerminalChoiceForTail(tail) {
    const choice = tail?.choice;
    // A live question park ships `choice.form` even when no menu parsed (options: []), so
    // a form-live frame is a choice the card renders rather than plain terminal text.
    if (!choice || typeof choice !== 'object' || (!Array.isArray(choice.options) && !choice.form)) return null;
    if (!choice.options?.length && !(choice.form && typeof choice.form === 'object')) return null;
    return choice;
  }

  function isTerminalChromeLine(line) {
    const text = String(line || '').trim();
    if (!text) return false;
    if (isTerminalBusyStatusLine(text)) return true;
    // Claude Code's permission-mode footer ("⏵⏵ auto mode on (shift+tab to cycle) · …", "? for shortcuts") is chrome,
    // never a Claude bubble; same vocabulary as lib/remote-submission-observer.js TRI_STATE_FOOTER_CHROME_RE.
    if (/(?:accept edits|auto mode|plan mode)\s+on\s+\(shift\+tab\s+to\s+cycle\)|\?\s+for\s+shortcuts\b/i.test(text)) return true;
    if (/^(?:esc|ctrl-c)\b.*(?:interrupt|cancel)/i.test(text)) return true;
    return /^(?:gpt|claude|codex|gemini|opencode)[\w.+-]*(?:\s+[\w.+-]+){0,8}\s+[·-]\s+(?:~|\/|\.\.?\/)/i.test(text);
  }

  function isTerminalBusyStatusLine(line) {
    const text = String(line || '').trim();
    if (!text) return false;
    return /^(?:[•●◦▪·*]\s*)?(?:Working|Thinking|Reading|Writing|Editing|Running|Searching|Planning|Analyzing|Calling|Using|Waiting|Processing|Crunching)\b.*\b(?:esc|interrupt|cancel)\b/i.test(text);
  }

  function isTerminalDividerLine(line) {
    const text = stripAnsi(String(line || '')).replace(/\u00a0/g, ' ').trim();
    if (!text) return false;
    const compact = text.replace(/\s+/g, '');
    if (!compact) return false;
    if (/^[─━═╌╍┄┅⎯—_=~*-]+$/.test(compact)) return compact.length >= 3;
    if (/^[·•]+$/.test(compact)) return compact.length >= 8;
    return false;
  }

  function stripTerminalEdgeDecorations(line) {
    return stripAnsi(String(line || ''))
      .replace(/\u00a0/g, ' ')
      .replace(/^[\s|│┃┆┊╎╏·•●◦▪*─━═╌╍┄┅⎯—_=~-]+/g, '')
      .replace(/[\s|│┃┆┊╎╏·•●◦▪*─━═╌╍┄┅⎯—_=~-]+$/g, '')
      .trim();
  }

  function isTerminalCompletionFooterLine(line) {
    const text = stripTerminalEdgeDecorations(line);
    if (!text) return false;
    return /^Worked for\s+\d+(?:\.\d+)?\s*(?:ms|msec|milliseconds?|s|sec|secs|seconds?|m|min|mins|minutes?|h|hr|hrs|hours?)(?:\s+\d+(?:\.\d+)?\s*(?:ms|msec|milliseconds?|s|sec|secs|seconds?|m|min|mins|minutes?|h|hr|hrs|hours?))*$/i.test(text);
  }

  function isTerminalNonContentLine(line) {
    return isTerminalDividerLine(line) || isTerminalCompletionFooterLine(line);
  }

  function isTerminalStatusLine(line) {
    const text = String(line || '').trim();
    if (!text) return false;
    if (isTerminalBusyStatusLine(text)) return true;
    if (/\besc to interrupt\b/i.test(text)) return true;
    return /^[•●◦▪]\s*(?:Working|Thinking|Reading|Writing|Editing|Running|Searching|Planning|Analyzing|Calling|Using|Waiting|Processing|Crunching)\b/i.test(text);
  }

  function normalizeLiveTerminalRows(rowsOrText, fallbackText) {
    if (Array.isArray(rowsOrText) && rowsOrText.length) {
      return rowsOrText.map((row) => {
        const source = row && typeof row === 'object' ? row : { text: row };
        const hasWrapped = Object.prototype.hasOwnProperty.call(source, 'wrapped')
          || Object.prototype.hasOwnProperty.call(source, 'isWrapped');
        const hasWrapKnown = Object.prototype.hasOwnProperty.call(source, 'wrapKnown');
        return {
          text: stripAnsi(String(source.text || '')).replace(/\u00a0/g, ' ').replace(/\r/g, '').replace(/\s+$/g, ''),
          wrapped: !!(source.wrapped || source.isWrapped),
          wrapKnown: hasWrapKnown ? !!source.wrapKnown : hasWrapped,
        };
      });
    }
    return String(fallbackText ?? rowsOrText ?? '').replace(/\r/g, '').split('\n').map((line) => ({
      text: line,
      wrapped: false,
      wrapKnown: false,
    }));
  }

  function cleanLiveTerminalRows(rows) {
    return (rows || []).filter((row) => !isTerminalNonContentLine(row?.text));
  }

  function terminalRowsText(rows) {
    return rows.map((row) => row?.text || '').join('\n');
  }

  function trimTurnRows(rows) {
    const copy = [...rows];
    while (copy.length && !String(copy[0]?.text || '').trim()) copy.shift();
    while (copy.length && !String(copy[copy.length - 1]?.text || '').trim()) copy.pop();
    return copy;
  }

  function findBusyStatusBeforeNextPrompt(rows, startIndex) {
    for (let i = startIndex + 1; i < rows.length; i += 1) {
      const line = rows[i]?.text || '';
      if (terminalPromptLineText(line) != null) return -1;
      if (isTerminalBusyStatusLine(line)) return i;
    }
    return -1;
  }

  function isPromptContinuationRow(row) {
    const text = String(row?.text || '').trim();
    if (!text) return true;
    if (terminalPromptLineText(text) != null) return false;
    if (isTerminalChromeLine(text) || isTerminalStatusLine(text) || isTerminalDividerLine(text)) return false;
    if (isTerminalAgentOutputLine(text)) return false;
    return true;
  }

  function isTerminalAgentOutputLine(line) {
    const text = String(line || '').trim();
    if (!text) return false;
    if (/^[⚠✓✔✗✘]\s*/.test(text)) return true;
    return /^(?:Error|Warning|Falling back|stream disconnected|Failed|Retrying)\b/i.test(text);
  }

  function promptContinuationFallback(promptText, rows, promptIndex) {
    // Codex can echo pasted or soft-wrapped prompts as several PTY rows where
    // only the first row has the prompt glyph. Treat likely continuation rows
    // as user text until a terminal boundary appears, so prompt fragments are
    // not rendered as assistant output.
    const text = String(promptText || '').trim();
    const nextRow = rows[promptIndex + 1];
    const next = String(nextRow?.text || '').trim();
    if (!text || !next) return false;
    if (!isPromptContinuationRow(nextRow)) return false;
    const statusIndex = findBusyStatusBeforeNextPrompt(rows, promptIndex);
    if (statusIndex > promptIndex + 1 && text.length >= 64) return true;
    if (/^\$[\w-]+\b/.test(text) && text.length >= 40) return true;
    if (text.length >= 82) return true;
    if (/[([{,;:]$/.test(text)) return true;
    return /\b(?:a|an|and|as|at|by|for|from|in|into|of|on|or|the|to|with|without)$/i.test(text);
  }

  function formatTurnText(current) {
    const rows = trimTurnRows(current?.rows || []);
    if (!rows.length) return '';
    if (current.role !== 'user') return terminalRowsText(rows).trim();
    let text = '';
    for (const row of rows) {
      const value = String(row?.text || '').trim();
      if (!value) continue;
      if (!text) {
        text = value;
      } else if (row.wrapped && !/^\[Image\s+#\d+:/i.test(value)) {
        text = `${text.replace(/\s+$/g, '')} ${value.replace(/^\s+/g, '')}`;
      } else {
        text += `\n${value}`;
      }
    }
    return text.trim();
  }

  function parseLiveTerminalTurns(rowsOrText) {
    const rows = normalizeLiveTerminalRows(rowsOrText);
    const turns = [];
    let current = null;
    let foundPrompt = false;

    const flush = () => {
      if (!current) return;
      const body = formatTurnText(current);
      if (body) turns.push({ role: current.role, text: body });
      current = null;
    };

    for (let index = 0; index < rows.length; index += 1) {
      const row = rows[index] || { text: '', wrapped: false, wrapKnown: false };
      const line = row.text || '';
      const promptText = terminalPromptLineText(line);
      if (promptText != null) {
        flush();
        foundPrompt = true;
        current = {
          role: 'user',
          rows: promptText ? [{ text: promptText, wrapped: false, wrapKnown: row.wrapKnown }] : [],
          fallbackContinuation: promptContinuationFallback(promptText, rows, index),
        };
        continue;
      }
      if (isTerminalDividerLine(line)) continue;
      if (isTerminalChromeLine(line) || isTerminalStatusLine(line)) {
        flush();
        continue;
      }
      if (current?.role === 'user') {
        if (row.wrapped || (current.fallbackContinuation && isPromptContinuationRow(row))) {
          current.rows.push({
            text: line,
            wrapped: true,
            wrapKnown: row.wrapKnown,
          });
          continue;
        }
        flush();
      }
      if (!current || current.role !== 'assistant') {
        flush();
        current = { role: 'assistant', rows: [] };
      }
      current.rows.push(row);
    }
    flush();

    return foundPrompt ? turns : null;
  }

  function renderLiveTerminalTurn(turn, tail, index, total) {
    const role = turn?.role === 'user' ? 'user' : 'assistant';
    const agent = state.activeSession?.agent || state.activeSession?.provider || 'Agent';
    const label = role === 'user' ? ((typeof sessionDeliveryPromptLabel === 'function' && sessionDeliveryPromptLabel(turn.text)) || 'You') : agent; // a CTM-typed delivery is not the owner's prompt
    const time = index === total - 1 ? messageTime(tail) : '';
    const bodyClass = role === 'user' ? 'live-terminal-prompt-text' : 'live-tail-text';
    const body = role === 'user'
      ? ((label !== 'You' && typeof sessionPeerBodyHtml === 'function' && sessionPeerBodyHtml(String(turn.text || '').replace(/^\s+/, ''), esc)) || esc(turn.text).replace(/\n/g, '<br>'))
      : terminalRowsToHtml(turn.text); // terminal ROWS, not chat markdown: keep every character
    return `
      <article class="message-row ${role === 'user' ? (label === 'You' ? 'self' : 'peer') : 'assistant'} live-tail-row live-terminal-turn" data-live-tail="true" data-live-tail-kind="${role === 'user' ? 'prompt' : 'response'}">
        <div class="message-head">
          <span>${esc(label)} <span class="live-pill">Live</span></span>
          ${time ? `<span class="message-time">${esc(time)}</span>` : ''}
        </div>
        <div class="message-body ${bodyClass}">${body}</div>
      </article>
    `;
  }

  function renderLiveTerminalResponse(turn, tail, index, total) {
    const agent = state.activeSession?.agent || state.activeSession?.provider || 'Agent';
    const time = index === total - 1 ? messageTime(tail) : '';
    const body = terminalRowsToHtml(turn?.text || ''); // terminal ROWS, not chat markdown: keep every character
    return `
      <div class="review-msg assistant live-terminal-response">
        <div class="msg-header">
          <span class="msg-role">${esc(agent)} <span class="live-pill">Live</span></span>
          ${time ? `<span class="msg-time">${esc(time)}</span>` : ''}
        </div>
        <div class="msg-text live-tail-text">${body}</div>
      </div>
    `;
  }

  // The composer's own text, as the server reports it. An empty composer (or an old server that
  // sends no `composer`) is not content, so nothing is shown.
  function liveComposerText(tail) {
    const composer = tail?.composer;
    if (!composer || composer.empty !== false) return '';
    return String(composer.text || '').trim();
  }

  function renderLiveTerminalPromptTurn(promptText, responseTurns, tail, index) {
    const key = mobileLiveTurnKey(tail, promptText || '', index);
    const actionKey = `${key}:submit`;
    const expanded = isTimelineTurnExpanded(key);
    const submitAction = state.detail.submitInputAction || {};
    const queuedAction = activeOutboxEntryByActionKey(actionKey);
    const submitBusy = submitAction.inFlightKey === actionKey || !!queuedAction;
    const submitCompleted = submitAction.completedKey === actionKey
      && Date.now() - Number(submitAction.completedAt || 0) < 15000;
    const submitLabel = queuedAction
      ? 'Queued'
      : submitBusy
        ? 'Sending...'
        : submitCompleted
          ? 'Sent'
          : 'Send prompt';
    const submitDisabled = submitBusy || submitCompleted;
    const promptBody = esc(promptText || '').replace(/\n/g, '<br>');
    const responseHtml = responseTurns.map((turn, responseIndex) => renderLiveTerminalResponse(turn, tail, responseIndex, responseTurns.length)).join('');
    return `
      <section class="prompt-turn live-prompt-turn live-tail-row${expanded ? ' expanded' : ''}" data-mobile-turn-key="${esc(key)}" data-turn-id="${esc(key)}" data-live-tail="true" data-live-tail-kind="terminal-prompt">
        <div class="prompt-turn-header" role="button" tabindex="0" aria-expanded="${expanded ? 'true' : 'false'}">
          <span class="prompt-turn-chevron">▶</span>
          <div class="prompt-turn-head-main">
            <div class="prompt-turn-live-title live-terminal-prompt-title prompt-turn-prompt" data-live-terminal-prompt="true">
              <span class="live-terminal-kicker">Current terminal input</span>
              <span class="live-terminal-helper">Not saved to transcript yet</span>
              <div class="msg-text live-terminal-prompt-text">${promptBody}</div>
            </div>
          </div>
          <div class="prompt-turn-meta">
            <button class="prompt-turn-action live-terminal-submit-action${submitBusy ? ' sending' : ''}${submitCompleted ? ' sent' : ''}" type="button" data-live-prompt-submit="true" data-live-prompt-action-key="${esc(actionKey)}" aria-label="Send current terminal input to the session"${submitDisabled ? ' disabled' : ''}>
              <span class="live-terminal-submit-icon" aria-hidden="true">${submitCompleted ? '✓' : '↵'}</span>
              <span>${esc(submitLabel)}</span>
            </button>
            <span class="prompt-turn-badge">terminal</span>
            <span class="prompt-turn-badge">not saved yet</span>
            <span class="prompt-turn-badge">${responseTurns.length || 'no'} repl${responseTurns.length === 1 ? 'y' : 'ies'}</span>
          </div>
        </div>
        <div class="prompt-turn-response">
          ${responseHtml}
        </div>
      </section>
    `;
  }

  // The question row renders exactly what the server sent in `tail.choice` and parses no terminal text
  // The surface itself (option list, flow strip, question form, control row, refuse
  // row) is drawn by the ONE component — public/m/prompt-card.js::renderPromptInto — so this function
  // draws only the turn SHELL and an empty mount, filled below from the live prompt once the HTML is in
  // the document. The old per-surface choice-card and form renderers are gone.
  function renderLiveTerminalChoiceTurn(choice, tail) {
    const fingerprint = String(choice?.fingerprint || '');
    const key = mobileLiveTurnKey(tail, fingerprint, 'choice');
    const time = messageTime(tail);
    const flow = choice?.flow && typeof choice.flow === 'object' ? choice.flow : null;
    const review = !!flow?.review;
    const midFlow = !!flow && !review;
    const isForm = !!choice?.form && typeof choice.form === 'object';
    const formChoice = !!choice?.requiresSubmit || isForm;
    const generation = Math.max(0, Number(choice?.generation || 0));
    const actionKey = window.CTMPromptCard.choiceActionKey({ sessionId: state.activeSession?.id, fingerprint, generation });
    const total = Math.max(1, Number(flow?.total || 0) || 1);
    // A structured question form counts its own questions (the deleted form renderer's own kicker, kept
    // verbatim so the surface loses no information); every other shape uses the shell's own word.
    const formQuestions = isForm && Array.isArray(choice.form.questions) ? choice.form.questions.length : 0;
    // The server cannot know which tab the user is on, so the kicker states the truthful count only.
    const kicker = midFlow
      ? `Question · ${Math.min(total, Math.max(0, Number(flow.answered || 0)))} of ${total} answered`
      : review
        ? 'Review your answers'
        : isForm
          ? `Claude is asking · ${formQuestions} question${formQuestions === 1 ? '' : 's'}`
          : formChoice ? 'Terminal form' : 'Terminal choice';
    const action = state.detail.choiceAction || emptyChoiceAction();
    const queuedChoice = activeOutboxEntryByActionKey(actionKey);
    const menuBusy = !!queuedChoice || action.inFlightKey === actionKey;
    const choiceSent = action.sentKey === actionKey && action.stillWaitingKey !== actionKey;
    const stillWaiting = action.stillWaitingKey === actionKey;
    const failedReason = action.failedKey === actionKey ? action.failedReason : '';
    // The sentence names a PHONE constant chosen by the model's structural flow signal
    // (the same one prompt-card.js draws its advance label from) — never the terminal's control row.
    const submitLabel = flow
      ? (flow.nextIsReview ? 'Review answers ›' : 'Next ›')
      : 'Submit selection';
    const helperText = menuBusy
      ? (queuedChoice
        ? (!navigator.onLine
          ? 'Queued on this phone. It will send when connected.'
          : queuedChoice.status === 'sending'
            ? 'Sending…'
            : 'Queued on this phone. Sending in background...')
        : 'Sending…')
      : choiceSent
        ? deliveryCopy('waiting_machine', deliveryTarget(state.activeSession?.id), { variant: 'sent' })
        : stillWaiting
          ? deliveryCopy('waiting_machine', deliveryTarget(state.activeSession?.id), { variant: 'still' })
          : failedReason
            ? failedReason
            : isForm
              ? 'Answer every question, then submit.'
              : formChoice
                ? `Choose an option, then tap ${submitLabel}.`
                : deliveryCopy('respond_on', deliveryTarget(state.activeSession?.id));
    return `
      <section class="prompt-turn live-prompt-turn terminal-choice-turn live-tail-row expanded" data-mobile-turn-key="${esc(key)}" data-turn-id="${esc(key)}" data-live-tail="true" data-live-tail-kind="terminal-choice">
        <div class="prompt-turn-header">
          <div class="prompt-turn-head-main">
            <div class="prompt-turn-live-title terminal-choice-title">
              <span class="terminal-choice-kickline"><span class="live-terminal-kicker terminal-choice-progress">${esc(kicker)}</span>${time ? `<span class="terminal-choice-time">${esc(time)}</span>` : ''}</span>
              <span class="live-terminal-helper terminal-choice-helper">${esc(helperText)}</span>
              <div class="prompt-inline-mount" data-prompt-mount="true"></div>
            </div>
          </div>
        </div>
      </section>
    `;
  }

  // A note + "Show terminal" button rendered INSTEAD of option buttons once a prompt instance
  // is known dead (server-flagged `prompt.stale`, or a terminal rejection recorded by
  // handleTerminalChoiceNoLongerActive). Sends nothing to the PTY — see handleResumePromptEscape.
  function renderResumePromptEscapeRow(prompt, identity) {
    return `
      <article class="remote-submission-row attention resume-prompt-escape" role="status">
        <div class="remote-submission-head">This prompt may no longer be live.</div>
        <div class="remote-submission-message">${esc(prompt.title || 'The terminal may have moved on.')}</div>
        <button class="resume-prompt-escape-button" type="button" data-resume-prompt-escape="true" data-resume-prompt-escape-identity="${esc(identity)}">Show terminal</button>
      </article>
    `;
  }

  function renderActiveResumePromptRow() {
    const resume = state.activeSession?.resume;
    const prompt = resume?.prompt;
    if (Number(resume?.schemaVersion) !== 2 || resume?.phase !== 'awaiting_user' || !prompt) return '';
    const identity = String(prompt.promptKey || prompt.fingerprint || '');
    // The user already tapped "Show terminal" for this exact prompt instance — stop
    // rendering this row entirely until the identity changes (a genuinely new prompt always
    // presents normally, mirroring the desktop card teardown).
    if (identity && state.resumePromptEscapedIdentity === identity) return '';
    if (prompt.stale === true || (identity && state.resumePromptRejectedIdentity === identity)) {
      return renderResumePromptEscapeRow(prompt, identity);
    }
    if (prompt.canSelectStructurally === true && Array.isArray(prompt.options) && prompt.options.length) {
      return renderLiveTerminalChoiceTurn({
        kind: 'resume',
        title: prompt.title || 'Choose how to continue',
        fingerprint: prompt.fingerprint,
        generation: Number(resume.generation || 0),
        requiresSubmit: false,
        flow: null,
        options: prompt.options.map((option) => ({
          value: String(option.value || ''),
          label: String(option.label || option.value || 'Continue'),
          description: '',
          checkbox: false,
          checked: false,
          selected: option.selected === true,
          freeText: false,
        })),
      }, { seq: Number(resume.generation || 0), timestamp: resume.startedAt || Date.now() });
    }
    return `
      <article class="remote-submission-row attention" role="status">
        <div class="remote-submission-head">${esc(deliveryCopy('input_required', deliveryTarget(state.activeSession?.id)))}</div>
        <div class="remote-submission-message">${esc(prompt.title || 'The terminal is waiting for input.')}</div>
      </article>
    `;
  }

  function renderLiveTerminalStandaloneTurn(turn, tail, index) {
    const key = mobileLiveTurnKey(tail, turn?.text || '', index);
    const expanded = isTimelineTurnExpanded(key);
    const agent = state.activeSession?.agent || state.activeSession?.provider || 'Agent';
    const preview = compactPreview(turn?.text || '');
    return `
      <section class="prompt-turn live-prompt-turn live-standalone-turn live-tail-row${expanded ? ' expanded' : ''}" data-mobile-turn-key="${esc(key)}" data-turn-id="${esc(key)}" data-live-tail="true" data-live-tail-kind="response">
        <div class="prompt-turn-header" role="button" tabindex="0" aria-expanded="${expanded ? 'true' : 'false'}">
          <span class="prompt-turn-chevron">▶</span>
          <div class="prompt-turn-head-main">
            <div class="prompt-turn-live-title">
              <span>Live terminal</span>
              <span class="terminal-tail-preview">${esc(preview)}</span>
            </div>
          </div>
          <div class="prompt-turn-meta">
            <span class="prompt-turn-badge">${esc(agent)}</span>
            <span class="prompt-turn-badge">live</span>
          </div>
        </div>
        <div class="prompt-turn-response">
          ${renderLiveTerminalResponse(turn, tail, 0, 1)}
        </div>
      </section>
    `;
  }

  function renderLiveTerminalConversationTurns(turns, tail) {
    const rows = [];
    const latestUserIndex = latestDurableUserMessageIndex();
    const composerText = liveComposerText(tail);
    let lastPromptIndex = -1;
    turns.forEach((turn, index) => { if (turn?.role === 'user') lastPromptIndex = index; });
    for (let index = 0; index < turns.length; index += 1) {
      const turn = turns[index];
      if (turn?.role !== 'user') {
        if (!durableTimelineCoversMessageText(turn?.text || '', ['assistant', 'summary', 'system'])) {
          rows.push(renderLiveTerminalStandaloneTurn(turn, tail, index));
        }
        continue;
      }
      const responses = [];
      let cursor = index + 1;
      while (cursor < turns.length && turns[cursor]?.role !== 'user') {
        responses.push(turns[cursor]);
        cursor += 1;
      }
      const visibleResponses = responses.filter((response) => (
        !durableTimelineCoversMessageText(response?.text || '', ['assistant', 'summary', 'system'])
      ));
      if (index === lastPromptIndex && composerText) {
        // Only the server-reported composer text is "current terminal input"; a prompt echo is not.
        rows.push(renderLiveTerminalPromptTurn(composerText, visibleResponses, tail, index));
      } else {
        const durablePrompt = durableUserPromptMatch(turn?.text || '');
        if (!durablePrompt || durablePrompt.index >= latestUserIndex) {
          visibleResponses.forEach((response, responseIndex) => {
            rows.push(renderLiveTerminalStandaloneTurn(response, tail, `${index}-${responseIndex}`));
          });
        }
      }
      index = cursor - 1;
    }
    return rows.join('');
  }

  function hasTimelineContent(box) {
    return !!(box && box.querySelector('.prompt-turn, .review-msg, .thought-group, .message-row, .live-tail-row'));
  }

  function renderLiveTailRow(tail, opts = {}) {
    if (!tail?.text) return '';
    // A question is always shown: the durable-transcript and covered-by-messages rules below
    // apply to plain tail text only.
    const choice = visibleLiveTerminalChoiceForTail(tail);
    if (choice) return renderLiveTerminalChoiceTurn(choice, tail);
    if (shouldHideLiveTailForDurableTranscript()) return '';
    const agent = state.activeSession?.agent || state.activeSession?.provider || 'Agent';
    const time = messageTime(tail);
    const clean = cleanTerminalTail(tail);
    const cleanRows = clean.rows;
    const cleanText = clean.text;
    if (!cleanText || terminalTailCoveredByMessages(tail, clean)) return '';
    const mode = opts.mode === 'normal' ? 'normal' : 'conversation';
    const turns = mode === 'conversation' ? parseLiveTerminalTurns(cleanRows) : null;
    if (turns) {
      if (!turns.length) return '';
      return renderLiveTerminalConversationTurns(turns, tail);
    }
    const key = mobileLiveTurnKey(tail, cleanText, 0);
    const openAttr = mode === 'normal' || isTimelineTurnExpanded(key) ? ' open' : '';
    const preview = compactPreview(cleanText);
    const formatted = terminalRowsToHtml(cleanText); // terminal ROWS, not chat markdown: keep every character
    return `
      <details class="terminal-tail-panel live-tail-row"${openAttr} data-live-tail="true" data-mobile-turn-key="${esc(key)}">
        <summary class="terminal-tail-summary">
          <span class="terminal-tail-main">
            <span class="terminal-tail-kicker">Live terminal</span>
            <span class="terminal-tail-preview">${esc(preview)}</span>
          </span>
          <span class="terminal-tail-meta">
            <span>${esc(agent)}</span>
            <span class="live-pill">Live</span>
            ${time ? `<span class="msg-time">${esc(time)}</span>` : ''}
          </span>
        </summary>
        <div class="msg-text message-body live-tail-text terminal-tail-body">${formatted}</div>
      </details>
    `;
  }

  function renderMemdaActivityRow(activity) {
    if (!activity?.label || !isMemdaSession(state.activeSession)) return '';
    const time = messageTime(activity);
    return `
      <article class="memda-activity-row live-tail-row" data-memda-activity="${esc(activity.type || 'activity')}">
        <div class="memda-activity-dot" aria-hidden="true"></div>
        <div class="memda-activity-copy">
          <span>${esc(activity.label)}</span>
          ${time ? `<span class="message-time">${esc(time)}</span>` : ''}
        </div>
      </article>
    `;
  }

  function mobileReviewRole(item) {
    const data = item?.data || {};
    const raw = String(item?.role || item?.eventType || data.type || item?.type || '').toLowerCase();
    if (raw === 'user' || raw === 'human' || raw === 'phone') return 'user';
    if (raw === 'summary') return 'summary';
    if (raw === 'system' || raw.includes('tool') || raw.includes('activity')) return 'system';
    return 'assistant';
  }

  function mobileAgentLabel(item) {
    const kind = messageKind(item);
    if (kind.cls === 'assistant' && kind.label && kind.label !== 'Claude') return kind.label;
    const source = `${state.activeSession?.agent || ''} ${state.activeSession?.provider || ''}`.toLowerCase();
    if (/(?:memda)/.test(source)) return 'Memda';
    if (/codex/.test(source)) return 'Codex';
    if (/gemini/.test(source)) return 'Gemini';
    if (/opencode/.test(source)) return 'OpenCode';
    if (/claude|anthropic/.test(source)) return 'Claude';
    return state.activeSession?.agent || state.activeSession?.provider || 'Agent';
  }

  function normalizeMobileReviewMessage(item) {
    const text = messageText(item).trim();
    if (!text) return null;
    const data = item?.data && typeof item.data === 'object' ? item.data : {};
    const timestamp = item?.timestamp || item?.created_at || item?.createdAt || item?.time || item?.ts || data.timestamp || data.created_at || data.createdAt || data.time || data.ts;
    const parentUuid = item?.parentUuid || data.parentUuid;
    const role = mobileReviewRole(item);
    const agentLabel = item?.agentLabel || data.agentLabel || ((role === 'assistant' || role === 'system') ? mobileAgentLabel(item) : undefined);
    return {
      ...item,
      ...data,
      role,
      type: role,
      text,
      timestamp,
      parentUuid,
      uuid: item?.uuid || data.uuid,
      agentLabel,
    };
  }

  const MOBILE_REVIEW_DUPLICATE_MIN_TEXT = 24;
  const MOBILE_REVIEW_DUPLICATE_TIME_WINDOW_MS = 60 * 1000;
  const MOBILE_REVIEW_DUPLICATE_INDEX_WINDOW = 2;

  function mobileReviewStableDedupeKey(item) {
    const key = timelineMessageKey(item);
    return key && key.startsWith('stable:') ? key : '';
  }

  function mobileReviewSemanticDedupeKey(item) {
    const role = mobileReviewRole(item);
    if (role === 'user') return '';
    if (role !== 'assistant' && role !== 'system' && role !== 'summary') return '';
    const text = normalizeCompareText(messageText(item));
    if (text.length < MOBILE_REVIEW_DUPLICATE_MIN_TEXT) return '';
    return `semantic:${role}:${text}`;
  }

  function mobileReviewMessagesAreSameTurn(existing, candidate, existingSourceIndex, candidateSourceIndex) {
    const existingMs = timelineTimestampMs(existing);
    const candidateMs = timelineTimestampMs(candidate);
    if (existingMs != null && candidateMs != null) {
      return Math.abs(existingMs - candidateMs) <= MOBILE_REVIEW_DUPLICATE_TIME_WINDOW_MS;
    }
    return Math.abs(Number(candidateSourceIndex || 0) - Number(existingSourceIndex || 0)) <= MOBILE_REVIEW_DUPLICATE_INDEX_WINDOW;
  }

  function mobileReviewDedupePriority(item) {
    const metadata = item?.metadata && typeof item.metadata === 'object' ? item.metadata : {};
    let score = 10;
    if (item?._mobileFinalSummary) score += 20;
    if (item?.liveActivity || metadata.provisional || isOptimisticPhoneTimelineMessage(item)) score -= 8;
    if (String(item?.source || metadata.source || '').includes('terminal-tail')) score -= 4;
    return score;
  }

  function shouldReplaceMobileReviewDuplicate(existing, candidate) {
    const candidatePriority = mobileReviewDedupePriority(candidate);
    const existingPriority = mobileReviewDedupePriority(existing);
    return candidatePriority > existingPriority;
  }

  function dedupeMobileReviewMessages(messages) {
    const output = [];
    const stableSeen = new Map();
    const semanticSeen = new Map();

    (messages || []).forEach((message, sourceIndex) => {
      const stableKey = mobileReviewStableDedupeKey(message);
      if (stableKey && stableSeen.has(stableKey)) {
        const existingIndex = stableSeen.get(stableKey);
        if (shouldReplaceMobileReviewDuplicate(output[existingIndex], message)) {
          output[existingIndex] = message;
        }
        return;
      }

      const semanticKey = mobileReviewSemanticDedupeKey(message);
      const candidates = semanticKey ? (semanticSeen.get(semanticKey) || []) : [];
      let duplicate = null;
      for (let index = candidates.length - 1; index >= 0; index -= 1) {
        const candidate = candidates[index];
        if (mobileReviewMessagesAreSameTurn(output[candidate.outputIndex], message, candidate.sourceIndex, sourceIndex)) {
          duplicate = candidate;
          break;
        }
      }
      if (duplicate) {
        if (shouldReplaceMobileReviewDuplicate(output[duplicate.outputIndex], message)) {
          output[duplicate.outputIndex] = message;
        }
        if (stableKey) stableSeen.set(stableKey, duplicate.outputIndex);
        return;
      }

      const outputIndex = output.length;
      output.push(message);
      if (stableKey) stableSeen.set(stableKey, outputIndex);
      if (semanticKey) {
        candidates.push({ outputIndex, sourceIndex });
        semanticSeen.set(semanticKey, candidates);
      }
    });

    return output;
  }

  function mobilePromptTurnKey(turn, idx) {
    if (!turn || typeof turn !== 'object') return `turn:${idx}`;
    // A Turn already carries a stable key ('setup:<sid>' | 'turn:<turnId>').
    if (turn.key) return turn.key;
    if (turn.type === 'setup') return 'turn:setup';
    const prompt = turn.prompt || null;
    const stable = prompt && timelineMessageKey(prompt);
    if (stable) return `turn:${stable}`;
    const text = normalizeCompareText(prompt?.text || '').slice(0, 180);
    return `turn:${idx}:${text}`;
  }

  function mobileLiveTurnKey(tail, text, index = 0) {
    const sessionId = activeTimelineExpansionSessionId();
    const normalized = normalizeCompareText(text).slice(0, 180);
    return `live:${sessionId}:${index}:${normalized || tail?.reason || 'terminal'}`;
  }

  // MR.buildTurns is the ONE turn builder (groupMessagesIntoTurns /
  // renderReviewTurns are retired); MR.renderReviewTurn(turn) takes no expand
  // opts any more, so per-turn expand-state restore on re-render happens
  // afterward in annotateMobilePromptTurns, keyed off each rendered turn
  // element's own data-turn-key (not an index-aligned rebuild of the turns).
  function renderMobileConversationTurns(messages) {
    const normalized = dedupeMobileReviewMessages((messages || []).map(normalizeMobileReviewMessage).filter(Boolean));
    if (!normalized.length) return [];
    if (window.MR?.buildTurns && window.MR?.renderReviewTurn) {
      // Pass the session id through so the setup
      // group's key is 'setup:<sessionId>', not the ambiguous 'setup:'.
      const ctx = { sessionId: activeTimelineExpansionSessionId() };
      const html = window.MR.buildTurns(normalized, ctx).map((turn) => window.MR.renderReviewTurn(turn)).join('');
      if (String(html || '').trim()) return [html];
    }
    return messages.map(renderMobileMessage).filter(Boolean);
  }

  function activeMemdaSessionIsRunning() {
    if (!isMemdaSession(state.activeSession)) return false;
    const status = normalizedSessionState(state.activeSession?.status);
    return status === 'running' || status === 'resuming';
  }

  function latestPromptNeedsMemdaLiveActivity(messages) {
    if (!activeMemdaSessionIsRunning()) return false;
    for (let index = (messages || []).length - 1; index >= 0; index -= 1) {
      const item = messages[index];
      const role = mobileReviewRole(item);
      if (role === 'assistant' || role === 'system' || role === 'summary') return false;
      if (role === 'user' && messageText(item).trim()) return true;
    }
    return false;
  }

  function memdaLiveActivityText() {
    const log = Array.isArray(state.detail.memdaActivityLog) ? state.detail.memdaActivityLog : [];
    const labels = log.length
      ? log.map((item) => String(item?.label || '').trim()).filter(Boolean).slice(-4)
      : (state.detail.memdaActivity?.label ? [state.detail.memdaActivity.label] : []);
    const lines = ['Memda is working on this prompt.'];
    if (labels.length) {
      for (const label of labels) lines.push(`- ${label}`);
    } else {
      lines.push('- Waiting for live session activity');
    }
    return lines.join('\n');
  }

  function projectedMemdaLiveActivityMessage(messages) {
    if (!latestPromptNeedsMemdaLiveActivity(messages)) return null;
    return {
      role: 'system',
      text: memdaLiveActivityText(),
      timestamp: state.detail.memdaActivity?.timestamp || new Date().toISOString(),
      uuid: `memda-live-activity-${state.activeSession?.id || 'active'}`,
      agentLabel: 'Memda',
      roleLabel: 'Memda',
      liveActivity: true,
      metadata: { source: 'memda-mobile-live-activity' },
    };
  }

  function canonicalTimelineImageSrc(raw) {
    const value = String(raw || '').trim();
    if (!value) return '';
    if (/^(?:blob|data):/i.test(value)) return value;
    try {
      return new URL(value, window.location.href).href;
    } catch {
      return value;
    }
  }

  function originalTimelineImageSrc(img) {
    const raw = String(img?.dataset?.ctmOriginalSrc || img?.getAttribute?.('src') || img?.src || '').trim();
    if (!raw) return '';
    return canonicalTimelineImageSrc(raw);
  }

  function cacheableTimelineImageSrc(src) {
    try {
      const url = new URL(src, window.location.href);
      return url.origin === window.location.origin && (url.pathname.startsWith('/api/images/file/') || /^\/api\/sessions\/[^/]+\/images\//.test(url.pathname));
    } catch {
      return false;
    }
  }

  function timelineThumbnailCacheSnapshot() {
    return mobileTimelineThumbnailCache?.snapshot() || [];
  }

  function ensureTimelineThumbnailCacheEntry(originalSrc) {
    return mobileTimelineThumbnailCache?.ensure(originalSrc) || null;
  }

  function applyTimelineThumbnailCache(img, rawSrc = '') {
    if (!img) return '';
    const originalSrc = canonicalTimelineImageSrc(rawSrc || img.dataset.ctmOriginalSrc || img.getAttribute('src') || img.src || '');
    if (!originalSrc) return '';
    img.dataset.ctmOriginalSrc = originalSrc;
    const entry = ensureTimelineThumbnailCacheEntry(originalSrc);
    if (!entry) return originalSrc;
    entry.lastUsed = Date.now();
    if (entry.objectUrl) {
      if (img.getAttribute('src') !== entry.objectUrl) img.setAttribute('src', entry.objectUrl);
      img.dataset.ctmThumbnailCached = '1';
    } else if (!/^blob:/i.test(String(img.getAttribute('src') || ''))) {
      img.removeAttribute('data-ctm-thumbnail-cached');
      if (canonicalTimelineImageSrc(img.getAttribute('src')) !== originalSrc) img.setAttribute('src', originalSrc);
    }
    return originalSrc;
  }

  function hydrateTimelineThumbnailCache(root) {
    root?.querySelectorAll?.('.msg-image-attachment img[src]').forEach((img) => {
      applyTimelineThumbnailCache(img);
    });
  }

  function reusableTimelineImageKey(img) {
    return originalTimelineImageSrc(img);
  }

  function collectReusableTimelineImages(box) {
    const byKey = new Map();
    if (!box) return byKey;
    box.querySelectorAll('.msg-image-attachment img[src]').forEach((img) => {
      const key = applyTimelineThumbnailCache(img);
      if (!key) return;
      if (!byKey.has(key)) byKey.set(key, []);
      byKey.get(key).push(img);
    });
    return byKey;
  }

  function syncPreservedTimelineImage(target, source) {
    const sourceOriginalSrc = originalTimelineImageSrc(source);
    const sourceAttrs = new Set();
    for (const attr of Array.from(source?.attributes || [])) {
      if (attr.name === 'src' || attr.name === 'data-ctm-original-src' || attr.name === 'data-ctm-thumbnail-cached') continue;
      sourceAttrs.add(attr.name);
      target.setAttribute(attr.name, attr.value);
    }
    for (const attr of Array.from(target.attributes || [])) {
      if (attr.name === 'src' || attr.name === 'data-ctm-original-src' || attr.name === 'data-ctm-thumbnail-cached') continue;
      if (!sourceAttrs.has(attr.name)) target.removeAttribute(attr.name);
    }
    applyTimelineThumbnailCache(target, sourceOriginalSrc);
  }

  function replaceTimelineHtml(box, html) {
    const markup = String(html || '');
    const reusableImages = collectReusableTimelineImages(box);
    if (!reusableImages.size) {
      box.innerHTML = markup;
      hydrateTimelineThumbnailCache(box);
      return;
    }
    const template = document.createElement('template');
    template.innerHTML = markup;
    template.content.querySelectorAll('.msg-image-attachment img[src]').forEach((nextImg) => {
      applyTimelineThumbnailCache(nextImg);
      const key = reusableTimelineImageKey(nextImg);
      const candidates = key ? reusableImages.get(key) : null;
      const existing = candidates && candidates.shift();
      if (!existing) return;
      syncPreservedTimelineImage(existing, nextImg);
      nextImg.replaceWith(existing);
    });
    box.replaceChildren(...Array.from(template.content.childNodes));
    hydrateTimelineThumbnailCache(box);
  }

  function detailTimelineMode() {
    return state.detail.viewMode === 'normal' ? 'normal' : 'conversation';
  }

  // The layout control is a two-segment group (`By prompt | Full log`): both labels are fixed, and the
  // segment in force is exposed by class `active` + aria-pressed. A tap SETS its mode (never flips).
  function updateDetailTimelineModeButton() {
    const group = $('detail-timeline-toggle');
    if (!group) return;
    const mode = detailTimelineMode();
    group.dataset.mode = mode;
    group.querySelectorAll('.timeline-layout-segment').forEach((segment) => {
      const active = segment.dataset.timelineMode === mode;
      segment.classList.toggle('active', active);
      segment.setAttribute('aria-pressed', active ? 'true' : 'false');
    });
  }

  function setDetailTimelineMode(mode) {
    const next = mode === 'normal' ? 'normal' : 'conversation';
    if (state.detail.viewMode === next) return;
    state.detail.viewMode = next;
    updateDetailTimelineModeButton();
    renderUnifiedTimeline({ forceBottom: true });
  }

  function wireMobilePromptTurns(box) {
    if (!box || !window.MR?.setPromptTurnExpanded) return;
    box.querySelectorAll('.prompt-turn-header').forEach((header) => {
      const turn = header.closest('.prompt-turn');
      if (!turn) return;
      const setExpanded = (next) => {
        window.MR.setPromptTurnExpanded(turn, next);
        syncMobilePromptTurnAction(turn, next);
        rememberTimelineTurnExpanded(turn.dataset.mobileTurnKey || turn.dataset.turnId || '', next);
      };
      const toggle = (ev) => {
        if (window.MR?.shouldIgnorePromptTurnHeaderToggle?.(ev, header)) return;
        if (ev?.target?.closest?.('a,button,input,textarea,select')) return;
        if (window.MR?.hasTextSelectionInside?.(header)) return;
        const next = !turn.classList.contains('expanded');
        setExpanded(next);
      };
      // The prompt card fills most of the header, so a tap ANYWHERE on it folds/unfolds the turn —
      // but only a real tap: the guarded click refuses a press that travelled (a drag-select of the
      // prompt text, a flick) or one during which the transcript scrolled (see prompt-turn-tap.js).
      window.CTMPromptTurnTap?.bindTurnTap?.(header, { scroller: box, onTap: toggle });
      header.addEventListener('keydown', (ev) => {
        if (ev.key !== 'Enter' && ev.key !== ' ') return;
        ev.preventDefault();
        toggle(ev);
      });
      const action = turn.querySelector('[data-prompt-turn-action="toggle"]');
      if (action) {
        action.addEventListener('click', (ev) => {
          ev.preventDefault();
          ev.stopPropagation();
          setExpanded(!turn.classList.contains('expanded'));
        });
      }
      const submit = turn.querySelector('[data-live-prompt-submit]');
      if (submit) {
        submit.addEventListener('click', (ev) => {
          ev.preventDefault();
          ev.stopPropagation();
          submitLiveTerminalInput(submit.dataset.livePromptActionKey || '');
        });
      }
    });
  }

  // The turn header IS the phone's turn toggle (role=button, tabindex=0, aria-expanded). Its content is
  // the whole "You" card, so its accessible name would be the prompt dump; the action label names it
  // instead, and the ▶ chevron (whose only meaning is the same expanded state) is hidden from AT.
  function syncMobilePromptTurnHeader(turn, expanded) {
    const header = turn?.querySelector?.('.prompt-turn-header');
    if (!header) return;
    header.setAttribute('aria-label', expanded ? 'Hide replies' : 'Show replies');
    header.querySelector('.prompt-turn-chevron')?.setAttribute('aria-hidden', 'true');
  }

  function syncMobilePromptTurnAction(turn, expanded = turn?.classList?.contains('expanded')) {
    const isExpanded = !!expanded;
    syncMobilePromptTurnHeader(turn, isExpanded);
    const button = turn?.querySelector?.('[data-prompt-turn-action="toggle"]');
    if (!button) return;
    button.textContent = isExpanded ? 'Hide details' : 'Full prompt';
    button.setAttribute('aria-expanded', isExpanded ? 'true' : 'false');
    button.setAttribute('aria-label', isExpanded ? 'Hide full prompt details' : 'Show full prompt');
  }

  function ensureMobilePromptTurnAction(turn) {
    if (!turn || turn.classList?.contains('setup-turn')) return;
    const meta = turn.querySelector?.('.prompt-turn-meta');
    const prompt = turn.querySelector?.('.prompt-turn-prompt .msg-text, .live-terminal-prompt-text');
    if (!meta || !prompt) return;
    let button = meta.querySelector('[data-prompt-turn-action="toggle"]');
    if (!button) {
      button = document.createElement('button');
      button.className = 'prompt-turn-action';
      button.type = 'button';
      button.dataset.promptTurnAction = 'toggle';
      meta.prepend(button);
    }
    syncMobilePromptTurnAction(turn);
  }

  function wireMobileLiveDetails(box) {
    if (!box) return;
    box.querySelectorAll('details.terminal-tail-panel[data-mobile-turn-key]').forEach((details) => {
      details.addEventListener('toggle', () => {
        rememberTimelineTurnExpanded(details.dataset.mobileTurnKey || '', details.open);
      });
    });
  }

  // The phone's one Show-more toggle; the disclosure store owns "is this reply open" (re-applied after every render).
  function toggleMobileMsgExpand(button) {
    const textEl = button?.previousElementSibling;
    if (!textEl || !textEl.classList || !textEl.classList.contains('msg-text')) return false;
    const willExpand = textEl.classList.contains('collapsed');
    textEl.classList.toggle('collapsed', !willExpand);
    window.DisclosureState?.remember?.(textEl, willExpand, activeTimelineExpansionSessionId());
    button.textContent = willExpand ? 'Show less' : 'Show more';
    button.setAttribute('aria-expanded', willExpand ? 'true' : 'false');
    return true;
  }

  // The renderer already stamps identity on every collapsible host (data-disclosure-*), so
  // this only foots the live-tail rows. The ordinal reverse-map (the renderer's `data-msg-idx` ->
  // array index) is gone, and so is any read of that ordinal attribute.
  function annotateMobileMessageKeys(box) {
    if (!box) return;
    box.querySelectorAll('[data-mobile-event-key]').forEach((row) => {
      const key = row.dataset.mobileEventKey || '';
      if (!key) return;
      row.dataset.mobileMessageKey = key;
      row.querySelectorAll('.msg-text, .message-body').forEach((textEl) => {
        textEl.dataset.mobileMessageKey = key;
        textEl.dataset.disclosureKind = 'msg';
        textEl.dataset.disclosureKey = `id:${key}`;
      });
    });
  }

  function wireMobileMsgExpandButtons(box) {
    if (!box) return;
    // Order matters: restore the remembered class state FIRST, then sync each button's text/aria from
    // the final class. `bind` is idempotent (it also foots the other disclosure kinds).
    window.DisclosureState?.apply?.(box, activeTimelineExpansionSessionId());
    window.DisclosureState?.bind?.(box, activeTimelineExpansionSessionId);
    box.querySelectorAll('.msg-expand').forEach((button) => {
      button.removeAttribute('onclick');
      button.type = 'button';
      const textEl = button.previousElementSibling;
      const expanded = !!(textEl && textEl.classList && !textEl.classList.contains('collapsed'));
      button.textContent = expanded ? 'Show less' : 'Show more';
      button.setAttribute('aria-expanded', expanded ? 'true' : 'false');
    });
  }

  function handleDetailMessagesClick(event) {
    const box = $('detail-messages');
    const loadOlder = event.target?.closest?.('[data-detail-load-older]');
    if (loadOlder && box?.contains(loadOlder)) {
      event.preventDefault();
      loadOlderDetailMessages().catch(() => {});
      return;
    }
    const loadActivity = event.target?.closest?.('[data-detail-load-activity]');
    if (loadActivity && box?.contains(loadActivity)) {
      event.preventDefault();
      loadHiddenDetailActivity().catch(() => {});
      return;
    }
    const retry = event.target?.closest?.('[data-detail-retry-messages]');
    if (retry && box?.contains(retry) && state.activeSession) {
      event.preventDefault();
      state.detail.history.error = '';
      loadMessages(state.activeSession, { forceBottom: false, fresh: true }).catch(() => {});
      return;
    }
    const resumePromptEscape = event.target?.closest?.('[data-resume-prompt-escape]');
    if (resumePromptEscape && box?.contains(resumePromptEscape)) {
      // Dismiss-only. This must never fall through to a choice/submit handler below — see
      // handleResumePromptEscape for the no-PTY-bytes contract.
      event.preventDefault();
      event.stopPropagation();
      handleResumePromptEscape(resumePromptEscape.dataset.resumePromptEscapeIdentity || '');
      return;
    }
    const livePromptSubmit = event.target?.closest?.('[data-live-prompt-submit]');
    if (livePromptSubmit && box?.contains(livePromptSubmit)) {
      event.preventDefault();
      event.stopPropagation();
      submitLiveTerminalInput(livePromptSubmit.dataset.livePromptActionKey || '').catch((err) => {
        setComposerStatus(err?.message || 'Could not send current terminal input.', 'error');
      });
      return;
    }
    const button = event.target?.closest?.('.msg-expand');
    if (!button || !box || !box.contains(button)) return;
    event.preventDefault();
    event.stopPropagation();
    toggleMobileMsgExpand(button);
  }

  function annotateMobilePromptTurns(box, mode) {
    if (!box) return;
    if (mode === 'conversation') {
      box.setAttribute('role', 'feed');
      box.setAttribute('aria-label', 'Session conversation grouped by prompt');
      const turns = Array.from(box.querySelectorAll('.prompt-turn'));
      turns.forEach((turn, idx) => {
        turn.setAttribute('role', 'article');
        turn.setAttribute('aria-posinset', String(idx + 1));
        turn.setAttribute('aria-setsize', String(turns.length));
        // Key expand-state restore off the rendered
        // element's own data-turn-key (from MR.renderReviewTurn) rather than
        // rebuilding turns from the raw, non-deduped `messages` array and
        // index-aligning into it — that rebuild could desync from `turns`
        // whenever dedupeMobileReviewMessages() dropped/merged a record.
        const key = turn.dataset.mobileTurnKey || turn.dataset.turnKey || mobilePromptTurnKey(null, idx);
        if (key) turn.dataset.mobileTurnKey = key;
        if (window.MR?.setPromptTurnExpanded) {
          window.MR.setPromptTurnExpanded(turn, isTimelineTurnExpanded(key));
        }
        ensureMobilePromptTurnAction(turn);
        const label = turn.querySelector('.prompt-turn-prompt .msg-text, .live-terminal-prompt-text, .prompt-turn-setup-title, .session-update-sender')?.textContent?.trim();
        if (label) turn.setAttribute('aria-label', label.slice(0, 120));
      });
      window.TurnActivityFold?.bindTurnActivity?.(box); return void window.SessionUpdateRuns?.bindSessionUpdateRuns?.(box); // Same box carries the activity-strip toggle; one delegated run-header toggle per box (idempotent)
    }
    box.removeAttribute('role');
    box.removeAttribute('aria-label');
  }

  function linkDetailDocumentReferences(box) {
    if (!box || !window.CTMDocLinks || typeof window.CTMDocLinks.linkifyElement !== 'function') return;
    const context = mobileDocumentContext();
    try {
      window.CTMDocLinks.linkifyElement(box, context);
      box.querySelectorAll?.('.ctm-doc-review-link').forEach((anchor) => {
        window.CTMMobileFileLinks?.bind(anchor, context, openMobileDocumentReference);
      });
    } catch (e) {
      console.warn('[mobile] document linkification failed:', e && e.message ? e.message : e);
    }
  }

  function renderUnifiedTimeline(opts = {}) {
    const box = activeTimelineBox();
    if (!box) return;
    if (state.docViewer.open && isDetailOpen()) return;
    const wasNearBottom = opts.forceBottom || isNearTimelineBottom(box);
    const scrollAnchor = wasNearBottom ? null : captureScrollAnchor(box, TIMELINE_SCROLL_ANCHOR_SELECTOR);
    const previousBottom = box.scrollHeight - box.scrollTop;
    const mode = detailTimelineMode();
    const projectedFinalMessage = completedLiveTailFinalMessage(state.detail.liveTail);
    const baseTimelineMessages = projectedFinalMessage
      ? state.detail.messages.concat(projectedFinalMessage)
      : state.detail.messages;
    const timelineMessages = sortTimelineMessageArray(durableTranscriptMessages(baseTimelineMessages));
    const projectedMemdaActivityMessage = projectedMemdaLiveActivityMessage(timelineMessages);
    const timelineWithLiveActivity = projectedMemdaActivityMessage
      ? sortTimelineMessageArray(timelineMessages.concat(projectedMemdaActivityMessage))
      : timelineMessages;
    const finalSummary = mobileFinalSummaryCandidate(timelineWithLiveActivity);
    const displayMessages = finalSummary
      ? timelineWithLiveActivity.map((item, index) => index === finalSummary.index ? { ...item, _mobileFinalSummary: true } : item)
      : timelineWithLiveActivity;
    const rows = mode === 'normal'
      ? displayMessages.map(renderMobileMessage).filter(Boolean)
      : renderMobileConversationTurns(displayMessages);
    const resumePromptRow = renderActiveResumePromptRow();
    const liveRow = projectedFinalMessage || resumePromptRow ? '' : renderLiveTailRow(state.detail.liveTail, { mode });
    const memdaActivityRow = mode === 'conversation' && projectedMemdaActivityMessage
      ? ''
      : renderMemdaActivityRow(state.detail.memdaActivity);
    const remoteSubmissionRows = renderRemoteSubmissionRows(displayMessages);
    const history = state.detail.history || {};
    const historyRows = [];
    if (history.error) {
      historyRows.push(window.CTMSessionUnreachable ? window.CTMSessionUnreachable.renderNotice({ refusal: history.refusal, error: history.error, esc, dismissId: 'unreachable:' + String(state.detail.sessionId || ''), dismissKey: history.refusal ? [history.refusal.machine || '', history.refusal.code || '', history.refusal.since || ''].join('|') : String(history.error || '') }) : `<div class="timeline-history-error" role="alert"><span>${esc(history.error)}</span><button type="button" data-detail-retry-messages>Retry</button></div>`); // An unreachable/restarting box gets the honest banner + reach facts; any other error keeps today's one-liner. app.js is line-frozen: the markup lives in public/m/session-unreachable.js. × keyed machine|code|since under id unreachable:<sessionId>
      const cachedTranscriptHtml = window.CTMSessionUnreachable ? window.CTMSessionUnreachable.renderCached({ refusal: history.refusal, esc }) : '';
      if (cachedTranscriptHtml) historyRows.push(cachedTranscriptHtml); // The hub's saved copy renders under the banner, in BOTH "By prompt" and "Full log" (the block is one row)
    }
    if (history.hasMore) {
      historyRows.push(`<button class="timeline-page-button" type="button" data-detail-load-older${history.loadingOlder ? ' disabled' : ''}>${history.loadingOlder ? 'Loading earlier messages...' : 'Load earlier messages'}</button>`);
    }
    const activityDetail = history.budget?.detail;
    const activityOffset = Number(history.activityOffset ?? activityDetail?.offset ?? 0);
    const activityEnd = Number(activityDetail?.endOffset ?? activityOffset);
    if (activityDetail && activityOffset < activityEnd) {
      historyRows.push(`<button class="timeline-page-button secondary" type="button" data-detail-load-activity${history.loadingActivity ? ' disabled' : ''}>${history.loadingActivity ? 'Loading activity...' : 'Load hidden activity'}</button>`);
    }
    if (historyRows.length) rows.unshift(`<div class="timeline-page-controls">${historyRows.join('')}</div>`);
    if (memdaActivityRow) rows.push(memdaActivityRow);
    if (remoteSubmissionRows) rows.push(remoteSubmissionRows);
    if (resumePromptRow) rows.push(resumePromptRow);
    if (liveRow) rows.push(liveRow);
    box.dataset.timelineMode = mode;
    // An empty box is only "no transcript" when there is no phone entry in flight. An
    // optimistic-only transcript (every row is the phone's own `phone-*` echo, which the display filter
    // above drops) has not completed its first durable load, so it keeps the honest placeholder instead
    // of the sentence a stalled live screen would show. Never a fabricated row — the copy is the state.
    const optimisticOnly = state.detail.messages.length > 0
      && durableTranscriptMessages(state.detail.messages).length === 0;
    replaceTimelineHtml(box, rows.length
      ? rows.join('')
      : `<div class="empty-state">${optimisticOnly ? 'Loading conversation...' : 'No transcript is available yet.'}</div>`);
    annotateMobileMessageKeys(box);
    annotateMobilePromptTurns(box, mode);
    // The mount pass lives in the ONE component; this hands it the app’s
    // own lookups and the SAME action bodies the deleted per-surface renderers used (→ the outbox).
    window.CTMPromptCard?.mountInlinePrompts?.(box, {
      current: currentRenderedTerminalChoice,
      choiceAction: state.detail.choiceAction || emptyChoiceAction(),
      outboxEntry: activeOutboxEntryByActionKey,
      toggles: () => window.CTMPromptCard?.toggleStates?.() || {},
      actions: privateTerminalChoiceActions,
      // The parent's ‹ Back nav handler hid the skill picker and the send menu
      // before moving; the mounted card's onNav must do the same. Restored through the deps the card
      // already takes, so app.js gains no new top-level function.
      beforeNav: () => { hideMobileSkillPicker(); hideSendMenu(); },
      onFreeText: beginFreeTextChoiceAnswer,
      submitChoice: submitTerminalChoice,
      submitForm: submitTerminalChoiceForm,
      onError: (message) => setComposerStatus(message, 'error'),
    });
    enhanceMobileFinalSummaryCards(box, displayMessages, mode, finalSummary);
    linkDetailDocumentReferences(box);
    if (mode === 'conversation') wireMobilePromptTurns(box);
    wireMobileLiveDetails(box);
    wireMobileMsgExpandButtons(box);
    bindRemoteOutboxActions(box);
    updateDetailTimelineModeButton();
    if (wasNearBottom) box.scrollTop = box.scrollHeight;
    else if (!restoreScrollAnchor(box, scrollAnchor)) box.scrollTop = Math.max(0, box.scrollHeight - previousBottom);
    updateRemoteSubmissionComposerStatus(displayMessages);
  }

  function renderRemoteSubmissionRows(coveredMessages = []) {
    const entries = [
      ...activeLocalOutboxSubmissionRows(coveredMessages),
      ...activeAcceptedRemoteSubmissionRows(coveredMessages),
      ...activeUnsettledRemoteSubmissions(coveredMessages),
    ];
    if (!entries.length) return '';
    return entries.map((submission) => {
      const attention = submission.attention ?? REMOTE_SUBMISSION_ATTENTION_STATUSES.has(submission.status);
      const statusLabel = submission.statusLabel || (attention ? 'Needs attention' : 'Waiting for agent');
      const message = submission.message || remoteSubmissionStatusMessage(submission);
      const preview = submission.textPreview ? `<div class="remote-submission-preview">${esc(submission.textPreview)}</div>` : '';
      const hiddenCount = Math.max(0, Number(submission.duplicateCount || 1) - 1);
      const repeats = hiddenCount
        ? `<div class="remote-submission-repeat">${esc(`${hiddenCount} matching earlier ${hiddenCount === 1 ? 'attempt is' : 'attempts are'} hidden.`)}</div>`
        : '';
      const kindClass = submission.kind ? ` ${esc(submission.kind)}` : '';
      // The parked outbox row carries the queue card's two controls, bound by the one handler below.
      const entry = submission.kind === 'outbox' ? state.remoteOutbox.find((item) => item.id === submission.id) || null : null;
      const actions = entry && remoteOutboxRowAction(entry)
        ? `<div class="remote-submission-actions"><button type="button" class="row-action secondary" data-remote-outbox-retry="${esc(entry.id)}"${!remoteOutboxManualCheckAllowed(entry) || pendingManualOutboxChecks.has(entry.id) ? ' disabled aria-disabled="true"' : ''}>${esc(remoteOutboxRowAction(entry))}</button><button type="button" class="row-action secondary" data-remote-outbox-remove="${esc(entry.id)}">Dismiss</button></div>`
        : '';
      return `
        <article class="remote-submission-row ${attention ? 'attention' : 'pending'}${kindClass}" role="status">
          <div class="remote-submission-head">${esc(statusLabel)}</div>
          <div class="remote-submission-message">${esc(message)}</div>
          ${preview}
          ${repeats}
          ${actions}
        </article>
      `;
    }).join('');
  }

  function messageText(item) {
    if (item == null) return '';
    if (typeof item === 'string') return item;
    const direct = item.text ?? item.message ?? item.summary ?? item.output;
    if (typeof direct === 'string') return direct;
    const content = item.content ?? item.data?.content ?? item.data?.text ?? item.data?.message;
    if (typeof content === 'string') return content;
    if (Array.isArray(content)) {
      return content.map((part) => {
        if (typeof part === 'string') return part;
        return part?.text || part?.content || part?.message || '';
      }).filter(Boolean).join('\n');
    }
    if (content && typeof content === 'object') {
      return content.text || content.message || '';
    }
    return '';
  }

  function messageKind(item, opts = {}) {
    const raw = String(item?.role || item?.eventType || item?.data?.type || item?.type || (opts.event ? 'event' : 'message')).toLowerCase();
    const explicitLabel = item?.agentLabel || item?.roleLabel || item?.data?.agentLabel || item?.data?.roleLabel || '';
    if (raw === 'user' || raw === 'human' || raw === 'phone') return (typeof sessionPeerKind === 'function' && sessionPeerKind(item, messageText(item))) || { cls: 'self', label: 'You' }; // a peer delivery is never "You"
    if (raw.includes('tool') || raw.includes('activity')) return { cls: 'tool', label: 'Activity' };
    if (raw === 'system' || raw === 'summary') return { cls: 'system', label: explicitLabel || (raw === 'summary' ? 'Summary' : 'System') };
    if (opts.event) return { cls: 'event', label: 'Live update' };
    if (raw.includes('memda') || raw.includes('memda')) return { cls: 'assistant', label: explicitLabel || 'Memda' };
    if (raw.includes('codex')) return { cls: 'assistant', label: explicitLabel || 'Codex' };
    if (raw.includes('claude') || raw === 'assistant') return { cls: 'assistant', label: explicitLabel || 'Claude' };
    return { cls: 'assistant', label: explicitLabel || item?.role || item?.type || 'Message' };
  }

  function messageTime(item) {
    const value = item?.timestamp || item?.created_at || item?.createdAt || item?.time || item?.ts;
    const ms = value ? Date.parse(value) || Number(value) || 0 : 0;
    if (!ms) return '';
    try {
      return new Date(ms).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
    } catch {
      return '';
    }
  }

  function _mobileSplitMemdaErrorDetailsTail(text) {
    const str = String(text || '');
    const idx = str.indexOf('Details: {');
    if (idx === -1) return { primary: str, raw: '' };
    return { primary: str.slice(0, idx).trim(), raw: str.slice(idx + 'Details: '.length).trim() };
  }

  const MOBILE_MEMDA_ERROR_DEFAULT_BODY = 'Memda encountered a provider error.';

  // Mirrors _safeRemediationUrl in public/js/message-renderer.js — see the note
  // there. `providerError` is persisted data, so a scheme check alone would let
  // a stored row point our own trusted-looking action button at any host.
  const MOBILE_MEMDA_REMEDIATION_HOSTS = ['console.anthropic.com', 'docs.anthropic.com', 'platform.claude.com', 'support.anthropic.com'];
  function _mobileSafeRemediationUrl(url) {
    const raw = String(url || '').trim();
    if (!raw) return '';
    if (raw.startsWith('/') && !raw.startsWith('//')) return raw;
    let parsed;
    try {
      parsed = new URL(raw);
    } catch (err) {
      return '';
    }
    if (parsed.protocol !== 'https:') return '';
    return MOBILE_MEMDA_REMEDIATION_HOSTS.indexOf(parsed.hostname.toLowerCase()) !== -1 ? parsed.href : '';
  }

  // Mirror desktop's structured Memda error card
  // (message-renderer.js _renderMemdaErrorCard / the live memda-session.js
  // appendProviderIssueNotice card) so mobile stops rendering raw provider
  // JSON as the primary message. Returns '' when there's nothing structured
  // to show (no metadata.providerError and no embedded raw-JSON tail) — the
  // caller then falls through to the generic message row, so ordinary
  // legacy history renders exactly as it does today.
  function renderMobileMemdaErrorCard(item, rawText, kind, time, key) {
    const providerError = item && item.metadata && item.metadata.providerError
      && typeof item.metadata.providerError === 'object'
      ? item.metadata.providerError
      : null;
    const strippedPrefix = String(rawText || '').replace(/^\[Memda (?:error|aborted)\]\s*/i, '');

    let title = '';
    let body = '';
    let raw = '';
    let remediation = null;

    if (providerError) {
      title = String(providerError.title || 'AI provider failed');
      const bodySplit = _mobileSplitMemdaErrorDetailsTail(providerError.userMessage || providerError.message || strippedPrefix);
      body = bodySplit.primary || MOBILE_MEMDA_ERROR_DEFAULT_BODY;
      raw = String(providerError.rawMessage || bodySplit.raw || '');
      if (providerError.remediation && typeof providerError.remediation === 'object') {
        const safeUrl = _mobileSafeRemediationUrl(providerError.remediation.url);
        if (safeUrl) remediation = { label: providerError.remediation.label, url: safeUrl };
      }
    } else {
      const split = _mobileSplitMemdaErrorDetailsTail(strippedPrefix);
      if (!split.raw) return '';
      body = split.primary || MOBILE_MEMDA_ERROR_DEFAULT_BODY;
      raw = split.raw;
    }

    let html = `<article class="message-row ${esc(kind.cls)} memda-error-msg${providerError ? ' provider' : ''}"${key ? ` data-mobile-event-key="${esc(key)}"` : ''}>`
      + `<div class="message-head"><span>${esc(kind.label)}</span>${time ? `<span class="message-time">${esc(time)}</span>` : ''}</div>`
      + '<div class="message-body">';
    if (title) html += `<div class="memda-error-title">${esc(title)}</div>`;
    html += `<div class="memda-error-body">${esc(body)}</div>`;
    if (raw) {
      html += `<details class="memda-error-details"${(typeof DisclosureState !== 'undefined' && DisclosureState) ? DisclosureState.hostAttrs('memda-err', item, raw) : ''}><summary>Provider details</summary><pre>${esc(raw)}</pre></details>`;
    }
    if (remediation) {
      html += `<div class="memda-error-actions"><a class="memda-session-action-btn primary" href="${esc(remediation.url)}" target="_blank" rel="noopener noreferrer">${esc(remediation.label || 'Open')}</a></div>`;
    }
    html += '</div></article>';
    return html;
  }

  function renderMobileMessage(item, opts = {}) {
    const text = messageText(item).trim();
    const attachmentHtml = window.MR?.renderImageAttachmentsHtml
      ? window.MR.renderImageAttachmentsHtml({ ...item, text })
      : '';
    if (!text && !attachmentHtml) return '';
    const kind = messageKind(item, opts);
    const time = messageTime(item);
    const key = opts.key || timelineMessageKey(item);
    const role = String(item?.role || '').toLowerCase();
    if (role === 'system' && /^\[Memda (?:error|aborted)\]/i.test(text)) {
      const memdaErrorCard = renderMobileMemdaErrorCard(item, text, kind, time, key);
      if (memdaErrorCard) return memdaErrorCard;
    }
    const displayText = window.MR?.stripImageAttachmentMetadata ? window.MR.stripImageAttachmentMetadata(text) : text;
    const formatted = (kind.cls === 'peer' && typeof sessionPeerBodyHtml === 'function' && sessionPeerBodyHtml(text, esc, window.MR?.formatMsgText && ((t) => window.MR.formatMsgText(t)))) || (displayText
      ? (window.MR?.formatMsgText ? window.MR.formatMsgText(displayText) : esc(displayText).replace(/\n/g, '<br>'))
      : '<span class="msg-empty">(image attachment)</span>'); // peer card: an image attachment renders this placeholder
    return `
      <article class="message-row ${esc(kind.cls)}"${key ? ` data-mobile-event-key="${esc(key)}"` : ''}>
        <div class="message-head"><span>${esc(kind.label)}</span>${time ? `<span class="message-time">${esc(time)}</span>` : ''}</div>
        <div class="message-body">${formatted}</div>
        ${attachmentHtml}
      </article>
    `;
  }

  function autoSizeComposer(input = composerElement('input')) {
    if (!input) return;
    input.style.height = 'auto';
    const maxHeight = Math.min(Math.round(window.innerHeight * 0.34), 168);
    // The floor is the editor's own CSS min-height, so the compact landscape stylesheet
    // can lower it to 40 px without editing app.css (portrait still reads 52 px from the same rule).
    const floor = parseFloat(getComputedStyle(input).minHeight) || 52;
    const nextHeight = Math.min(Math.max(input.scrollHeight, floor), maxHeight);
    input.style.height = `${nextHeight}px`;
    input.style.overflowY = input.scrollHeight > maxHeight ? 'auto' : 'hidden';
  }

  function setComposerStatus(text, kind, input = null, opts = {}) {
    const status = composerElement('status', input);
    if (!status) return;
    // The claim is dropped only where the user's own intent moved on — typing, opening/closing a session, the Clear button (opts.releaseClaim). An attachment or submission clear must NOT release it.
    if (opts.releaseClaim === true) state.composerClaim = { sessionId: '', entryId: '' };
    status.textContent = text || '';
    status.className = `composer-status ${kind || ''}`.trim();
    if (opts.source) status.dataset.statusSource = opts.source;
    else delete status.dataset.statusSource;
    if (opts.sendId) status.dataset.statusSend = opts.sendId; else delete status.dataset.statusSend;
    globalThis.CTMPromptCardTriggers?.renderComposerAction?.(status, opts.action || null); // An optional inline action (for example Open terminal on the waiting-for-approval copy). Every other caller passes none, so nothing changes.
  }

  function setAttachmentComposerStatus(text, kind = '', input = null) {
    setComposerStatus(text, kind, input, { source: COMPOSER_ATTACHMENT_STATUS_SOURCE });
  }

  function clearComposerStatusForTyping(input = null) {
    const status = composerElement('status', input);
    if (!status) return;
    if (status.dataset.statusSource === COMPOSER_ATTACHMENT_STATUS_SOURCE) return;
    setComposerStatus('', '', input, { releaseClaim: true }); // The user is typing again — the composer no longer speaks for the claimed send
  }

  function setControlStatus(text, kind) {
    state.controlStatus = {
      sessionId: state.activeSession?.id || state.controlStatus?.sessionId || '',
      text: String(text || ''),
      kind: String(kind || ''),
    };
    const status = $('detail-control-status');
    if (!status) {
      setComposerStatus(text, kind);
      return;
    }
    status.textContent = text || '';
    status.className = `control-status ${kind || ''}`.trim();
  }

  function hideSendMenu() {
    if (state.sendMenu.holdTimer) {
      clearTimeout(state.sendMenu.holdTimer);
      state.sendMenu.holdTimer = null;
    }
    state.sendMenu.touchStartX = null;
    state.sendMenu.touchStartY = null;
    const menu = $('send-menu');
    if (menu) menu.hidden = true;
    state.sendMenu.suppressNextClick = false;
    const button = $('detail-send');
    if (button) button.setAttribute('aria-expanded', 'false');
  }

  function showSendMenu(opts) {
    opts = opts || {};
    if (!state.activeSession || state.controlSending) return false;
    const menu = $('send-menu');
    const button = $('detail-send');
    if (!menu || !button || button.disabled) return false;
    hideMobileSkillPicker();
    updateModelPickerButtons();
    menu.hidden = false;
    button.setAttribute('aria-expanded', 'true');
    state.sendMenu.suppressNextClick = opts.suppressNextClick !== false;
    if (opts.focus !== false) menu.querySelector('.send-menu-item:not([hidden]):not(:disabled)')?.focus({ preventScroll: true });
    return true;
  }

  function startSendHold(event) {
    if (event.button != null && event.button !== 0) return;
    if (!state.activeSession) return;
    if (state.sendMenu.holdTimer) clearTimeout(state.sendMenu.holdTimer);
    const point = event.touches?.[0] || event;
    state.sendMenu.touchStartX = Number.isFinite(point?.clientX) ? point.clientX : null;
    state.sendMenu.touchStartY = Number.isFinite(point?.clientY) ? point.clientY : null;
    state.sendMenu.holdTimer = setTimeout(() => {
      state.sendMenu.holdTimer = null;
      state.sendMenu.touchStartX = null;
      state.sendMenu.touchStartY = null;
      showSendMenu({ focus: false });
    }, SEND_LONG_PRESS_MS);
  }

  function cancelSendHold() {
    if (!state.sendMenu.holdTimer) return;
    clearTimeout(state.sendMenu.holdTimer);
    state.sendMenu.holdTimer = null;
    state.sendMenu.touchStartX = null;
    state.sendMenu.touchStartY = null;
  }

  function cancelSendHoldOnMove(event) {
    if (!state.sendMenu.holdTimer) return;
    const point = event.touches?.[0] || event;
    const startX = state.sendMenu.touchStartX;
    const startY = state.sendMenu.touchStartY;
    if (!Number.isFinite(startX) || !Number.isFinite(startY) || !Number.isFinite(point?.clientX) || !Number.isFinite(point?.clientY)) return;
    const dx = point.clientX - startX;
    const dy = point.clientY - startY;
    if (Math.hypot(dx, dy) > 14) cancelSendHold();
  }

  function handleSendButtonClick(event) {
    const menu = $('send-menu');
    const menuOpen = !!menu && !menu.hidden;
    if (state.sendMenu.suppressNextClick) {
      event.preventDefault();
      event.stopPropagation();
      state.sendMenu.suppressNextClick = false;
      return;
    }
    if (menuOpen) {
      event.preventDefault();
      event.stopPropagation();
      hideSendMenu();
    }
  }

  function handleSendButtonContextMenu(event) {
    if (!state.activeSession) return;
    event.preventDefault();
    showSendMenu({ focus: false });
  }

  function handleSendButtonKeydown(event) {
    if (event.key === 'Escape') {
      hideSendMenu();
      return;
    }
    if ((event.key === 'ArrowUp' || event.key === 'ContextMenu') && state.activeSession) {
      event.preventDefault();
      showSendMenu({ focus: true });
    }
  }

  function shouldKeepSendMenuOpen(target) {
    return !!target.closest?.('#send-menu, #detail-send');
  }

  function mobileQueueSession() {
    const id = state.queueBuilder.sessionId || state.activeSession?.id || state.detail.sessionId || '';
    return state.sessions.find((item) => item.id === id || item.sessionId === id) || state.activeSession || null;
  }

  function mobileQueueSessionTitle() {
    const session = mobileQueueSession();
    return searchResultTitle(session || { id: state.queueBuilder.sessionId });
  }

  function queueItemText(item) {
    return String(item?.text || item?.body || item?.prompt || '');
  }

  function normalizeMobileQueueItem(item, index = 0) {
    const images = Array.isArray(item?.images) ? item.images : [];
    const text = queueItemText(item);
    const title = String(item?.title || text.trim().slice(0, 64) || (images.length ? `${images.length} attachment${images.length === 1 ? '' : 's'}` : `Prompt ${index + 1}`)).trim();
    const status = String(item?.status || 'pending').toLowerCase();
    return {
      id: String(item?.id || `mobile-queue-${Date.now()}-${index}`),
      type: item?.type || 'inline',
      promptId: item?.promptId || item?.prompt_id || null,
      title,
      text,
      images,
      status: ['pending', 'sent', 'sending', 'skipped', 'failed'].includes(status) ? status : 'pending',
    };
  }

  function mobileQueuePendingEntries(pane = state.queueBuilder) {
    return pane.items
      .map((item, index) => ({ item, index }))
      .filter(({ item }) => {
        const status = String(item?.status || 'pending').toLowerCase();
        const hasContent = !!queueItemText(item).trim() || (Array.isArray(item?.images) && item.images.length > 0);
        return hasContent && status !== 'sent' && status !== 'skipped';
      });
  }

  function setQueueBuilderStatus(text, kind = '') {
    state.queueBuilder.status = text || '';
    state.queueBuilder.statusKind = kind || '';
    const status = $('queue-builder-status');
    if (!status) return;
    status.textContent = state.queueBuilder.status;
    status.className = `queue-builder-status ${state.queueBuilder.statusKind}`.trim();
  }

  function queueBuilderErrorMessage(err, fallback = 'Queue action failed.') {
    return responseErrorMessage(err?.payload, err?.message || err?.code || fallback) || fallback;
  }

  function queueBuilderDraftPayload(pane = state.queueBuilder) {
    return {
      mode: pane.mode === 'auto' ? 'auto' : 'manual',
      items: pane.items.map((item, index) => ({
        id: item.id,
        type: item.type || 'inline',
        promptId: item.promptId || null,
        title: item.title || `Prompt ${index + 1}`,
        text: queueItemText(item),
        images: Array.isArray(item.images) ? item.images : [],
        status: item.status || 'pending',
      })),
    };
  }

  const privateQueueActions = window.CTMMobilePrivateQueueActions.createPrivateQueueActions({
    getState: () => state,
    captureLease: () => mobilePrivateLease,
    isLeaseCurrent: privateLeaseCurrent,
    privateScopeChangedError,
    responseErrorCode,
    responseErrorMessage,
    setConnection: (lease) => { if (privateLeaseCurrent(lease)) setConnection(liveConnectionKind(), 'Live'); },
    api,
    makeDraftPayload: queueBuilderDraftPayload,
    pendingEntries: mobileQueuePendingEntries,
    normalizeItem: normalizeMobileQueueItem,
    itemText: queueItemText,
    errorMessage: queueBuilderErrorMessage,
    getElementById: $,
    setStatus: (origin, text, kind) => { if (privateQueueActions.isOriginCurrent(origin)) setQueueBuilderStatus(text, kind); },
    setBusy: (origin, kind, busy) => {
      if (!privateQueueActions.isOriginCurrent(origin)) return;
      if (kind === 'loading') origin.pane.loading = !!busy;
      if (kind === 'saving') origin.pane.saving = !!busy;
      if (kind === 'sending') origin.pane.sending = !!busy;
      renderQueueBuilderSheet();
    },
    render: (origin) => { if (privateQueueActions.isOriginCurrent(origin)) renderQueueBuilderSheet(); },
    reportError: (tag, err, details) => window.ClientErrors.report(tag, err, details),
    warn: (...args) => console.warn(...args),
  });

  function runQueueBuilderMutation(action, opts = {}) {
    return privateQueueActions.runMutation(action, opts);
  }
  function saveMobileQueueDraft(opts = {}) { return privateQueueActions.saveDraft(opts); }
  function loadMobileQueueDraft(sessionId) { return privateQueueActions.loadDraft(sessionId); }

  function renderQueueBuilderSheet() {
    const sheet = $('queue-builder-sheet');
    if (!sheet || sheet.hidden) return;
    const qb = state.queueBuilder;
    const pending = mobileQueuePendingEntries();
    const subtitle = $('queue-builder-subtitle');
    if (subtitle) {
      subtitle.textContent = qb.sessionId
        ? `${mobileQueueSessionTitle()} · ${pending.length}/${qb.items.length} pending`
        : 'Pick a session before building a queue.';
    }
    const mode = $('queue-builder-mode');
    if (mode) {
      const auto = qb.mode === 'auto';
      mode.textContent = auto ? 'Auto advance' : 'Manual';
      mode.setAttribute('aria-pressed', auto ? 'true' : 'false');
      mode.disabled = qb.saving || qb.sending;
    }
    const clear = $('queue-builder-clear');
    if (clear) clear.disabled = qb.saving || qb.sending || !qb.items.some((item) => String(item.status || '') === 'sent');
    const add = $('queue-builder-add');
    if (add) add.disabled = qb.saving || qb.sending;
    const sendNext = $('queue-builder-send-next');
    if (sendNext) sendNext.disabled = qb.loading || qb.sending || pending.length === 0;
    const sendAll = $('queue-builder-send-all');
    if (sendAll) {
      sendAll.disabled = qb.loading || qb.sending || pending.length === 0;
      sendAll.textContent = pending.length > 1 ? `Send all (${pending.length})` : 'Send all';
    }
    setQueueBuilderStatus(qb.status, qb.statusKind);
    const list = $('queue-builder-list');
    if (!list) return;
    if (qb.loading) {
      list.innerHTML = '<div class="mobile-queue-loading">Loading queue draft...</div>';
      return;
    }
    if (!qb.items.length) {
      list.innerHTML = '<div class="mobile-queue-empty">No queued prompts yet. Add one here or save a queue from the desktop builder.</div>';
      return;
    }
    list.innerHTML = qb.items.map((item, index) => {
      const images = Array.isArray(item.images) ? item.images : [];
      const status = String(item.status || 'pending');
      const editing = qb.editingIndex === index;
      const text = queueItemText(item);
      const title = item.title || text.trim().slice(0, 64) || `Prompt ${index + 1}`;
      const attachment = images.length ? `<span class="mobile-queue-attachment-pill">${images.length} file${images.length === 1 ? '' : 's'}</span>` : '';
      const sentCollapsed = status === 'sent' && !editing;
      const body = editing
        ? `<div class="mobile-queue-edit">
            <textarea data-queue-edit-input="${index}" rows="5">${esc(qb.editDraft)}</textarea>
            <div class="mobile-queue-edit-actions">
              <button type="button" data-queue-action="save-edit">Save</button>
              <button type="button" data-queue-action="cancel-edit">Cancel</button>
            </div>
          </div>`
        : sentCollapsed ? ''
        : `<p class="mobile-queue-text">${esc(text || '(attachment only)')}</p>
          <div class="mobile-queue-item-actions">
            <button type="button" data-queue-action="edit">Edit</button>
            <button type="button" data-queue-action="up" ${index === 0 ? 'disabled' : ''}>Up</button>
            <button type="button" data-queue-action="down" ${index === qb.items.length - 1 ? 'disabled' : ''}>Down</button>
            <button type="button" data-queue-action="remove">Remove</button>
          </div>`;
      return `<article class="mobile-queue-item ${status === 'sent' ? 'is-sent' : ''} ${sentCollapsed ? 'is-collapsed' : ''}" data-queue-index="${index}">
        <div class="mobile-queue-item-head">
          <div>
            <div class="mobile-queue-item-title">${esc(title)}</div>
            <div class="mobile-queue-item-meta">
              <span class="mobile-queue-status-pill">${esc(status)}</span>
              ${attachment}
            </div>
          </div>
        </div>
        ${body}
      </article>`;
    }).join('');
  }

  function openQueueBuilderFromSendMenu() {
    const lease = mobilePrivateLease;
    if (!privateLeaseCurrent(lease)) {
      setComposerStatus('Verify this phone before opening a session queue.', 'error');
      return;
    }
    const session = state.activeSession || {};
    const sessionId = String(session.id || state.detail.sessionId || '').trim();
    hideSendMenu();
    if (!sessionId) {
      setComposerStatus('Open a session before building a queue.', 'error');
      return;
    }
    state.queueBuilder = {
      ...state.queueBuilder,
      open: true,
      sessionId,
      loading: false,
      saving: false,
      sending: false,
      error: '',
      status: '',
      statusKind: '',
      mode: 'manual',
      items: [],
      editingIndex: -1,
      editDraft: '',
      saveOperationToken: null,
      saveBusyToken: null,
      sendOperationToken: null,
    };
    const form = $('queue-builder-add-form');
    if (form) {
      const origin = privateQueueActions.captureOrigin(sessionId);
      const replacement = form.cloneNode(true);
      form.replaceWith(replacement);
      const queueInput = replacement.querySelector('#queue-builder-input');
      if (queueInput) queueInput.value = '';
      replacement.addEventListener('submit', (event) => addMobileQueueItem(event, origin));
    }
    const sheet = $('queue-builder-sheet');
    if (sheet) sheet.hidden = false;
    renderQueueBuilderSheet();
    loadMobileQueueDraft(sessionId).catch(window.ClientErrors.tail('mobile:queue-draft-load'));
  }

  function closeQueueBuilder() {
    const origin = privateQueueActions.captureOrigin();
    if (!privateQueueActions.isOriginCurrent(origin)) return;
    const sheet = $('queue-builder-sheet');
    if (sheet) sheet.hidden = true;
    state.queueBuilder.open = false;
    state.queueBuilder.editingIndex = -1;
    state.queueBuilder.editDraft = '';
  }

  function addMobileQueueItem(event, origin = null) {
    event?.preventDefault?.();
    const operation = origin || privateQueueActions.captureOrigin();
    if (!privateQueueActions.isOriginCurrent(operation)) return;
    const input = $('queue-builder-input');
    const text = String(input?.value || '').trim();
    if (!text) {
      setQueueBuilderStatus('Type a prompt before adding it.', 'error');
      input?.focus?.();
      return;
    }
    operation.pane.items.push(normalizeMobileQueueItem({ text, title: text.slice(0, 64), status: 'pending' }, operation.pane.items.length));
    if (input) input.value = '';
    renderQueueBuilderSheet();
    saveMobileQueueDraft({ report: false, origin: operation }).catch(window.ClientErrors.tail('mobile:queue-draft-save'));
  }

  function editMobileQueueItem(index) {
    const origin = privateQueueActions.captureOrigin();
    if (!privateQueueActions.isOriginCurrent(origin)) return;
    const pane = origin.pane;
    const item = pane.items[index];
    if (!item) return;
    pane.editingIndex = index;
    pane.editDraft = queueItemText(item);
    renderQueueBuilderSheet();
    const list = $('queue-builder-list');
    const input = list?.querySelector(`[data-queue-edit-input="${index}"]`);
    setTimeout(() => {
      if (privateQueueActions.isOriginCurrent(origin) && pane.items.includes(item) && input?.isConnected && list?.contains(input)) input.focus();
    }, 0);
  }

  function saveMobileQueueEdit(index) {
    const origin = privateQueueActions.captureOrigin();
    if (!privateQueueActions.isOriginCurrent(origin)) return;
    const pane = origin.pane;
    const item = pane.items[index];
    if (!item) return;
    const text = String(pane.editDraft || '').trim();
    if (!text && !(Array.isArray(item.images) && item.images.length)) {
      setQueueBuilderStatus('Prompt text cannot be empty unless it has attachments.', 'error');
      return;
    }
    pane.items[index] = normalizeMobileQueueItem({ ...item, text, title: item.title || text.slice(0, 64) }, index);
    pane.editingIndex = -1;
    pane.editDraft = '';
    renderQueueBuilderSheet();
    saveMobileQueueDraft({ report: false, origin }).catch(window.ClientErrors.tail('mobile:queue-draft-save'));
  }

  function moveMobileQueueItem(index, delta) {
    const origin = privateQueueActions.captureOrigin();
    if (!privateQueueActions.isOriginCurrent(origin)) return;
    const next = index + delta;
    const pane = origin.pane;
    const items = pane.items;
    if (index < 0 || next < 0 || index >= items.length || next >= items.length) return;
    const [item] = items.splice(index, 1);
    items.splice(next, 0, item);
    pane.editingIndex = -1;
    pane.editDraft = '';
    renderQueueBuilderSheet();
    saveMobileQueueDraft({ report: false, origin }).catch(window.ClientErrors.tail('mobile:queue-draft-save'));
  }

  function removeMobileQueueItem(index) {
    const origin = privateQueueActions.captureOrigin();
    if (!privateQueueActions.isOriginCurrent(origin)) return;
    const pane = origin.pane;
    if (index < 0 || index >= pane.items.length) return;
    pane.items.splice(index, 1);
    pane.editingIndex = -1;
    pane.editDraft = '';
    renderQueueBuilderSheet();
    saveMobileQueueDraft({ report: false, origin }).catch(window.ClientErrors.tail('mobile:queue-draft-save'));
  }

  function clearSentMobileQueueItems() {
    const origin = privateQueueActions.captureOrigin();
    if (!privateQueueActions.isOriginCurrent(origin)) return;
    const pane = origin.pane;
    const before = pane.items.length;
    pane.items = pane.items.filter((item) => String(item.status || '') !== 'sent');
    if (pane.items.length === before) return;
    renderQueueBuilderSheet();
    saveMobileQueueDraft({ report: false, origin }).catch(window.ClientErrors.tail('mobile:queue-draft-save'));
  }

  function handleQueueBuilderListClick(event) {
    const list = $('queue-builder-list');
    const button = event.target.closest?.('[data-queue-action]');
    const origin = privateQueueActions.captureOrigin();
    if (!button || !list?.contains(button) || !button.isConnected || !privateQueueActions.isOriginCurrent(origin)) return;
    event.preventDefault();
    const card = button.closest('[data-queue-index]');
    const index = Number(card?.dataset.queueIndex);
    const action = button.dataset.queueAction;
    if (!Number.isFinite(index) || !card || !list.contains(card) || !origin.pane.items[index]) return;
    if (action === 'edit') editMobileQueueItem(index);
    if (action === 'save-edit') saveMobileQueueEdit(index);
    if (action === 'cancel-edit') {
      origin.pane.editingIndex = -1;
      origin.pane.editDraft = '';
      renderQueueBuilderSheet();
    }
    if (action === 'up') moveMobileQueueItem(index, -1);
    if (action === 'down') moveMobileQueueItem(index, 1);
    if (action === 'remove') removeMobileQueueItem(index);
  }

  function handleQueueBuilderListInput(event) {
    const list = $('queue-builder-list');
    const origin = privateQueueActions.captureOrigin();
    if (!event.target?.matches?.('[data-queue-edit-input]') || !list?.contains(event.target)
      || !event.target.isConnected || !privateQueueActions.isOriginCurrent(origin)) return;
    origin.pane.editDraft = event.target.value;
  }

  function toggleMobileQueueMode() {
    const origin = privateQueueActions.captureOrigin();
    if (!privateQueueActions.isOriginCurrent(origin)) return;
    origin.pane.mode = origin.pane.mode === 'auto' ? 'manual' : 'auto';
    renderQueueBuilderSheet();
    saveMobileQueueDraft({ report: false, origin }).catch(window.ClientErrors.tail('mobile:queue-draft-save'));
  }

  function sendMobileQueue(opts = {}) { return privateQueueActions.sendQueue(opts); }

  function memdaModelProviderSort(provider) {
    const order = { anthropic: 1, openai: 2, google: 3, deepseek: 4, moonshot: 5, zai: 6, ollama: 7, mlx: 8 };
    return order[providerKey(provider)] || 20;
  }

  // Search text: label, ids, and every route's model id and provider name (a Fireworks-hosted route finds its maker's model).
  function memdaModelSearchText(row, label) {
    const routes = (Array.isArray(row.routes) ? row.routes : []).flatMap((r) => [r?.model_id, r?.provider_name]);
    return [label, row.model_id, row.id, row.provider_name, ...routes].join(' ').toLowerCase();
  }

  function memdaModelCountLine(c, shown) { return `${c?.models ?? shown} models${c?.hidden_non_chat > 0 ? ` \u00b7 ${c.hidden_non_chat} non-chat hidden` : ''}`; }

  function normalizeMemdaPhoneModels(payload) {
    const rows = Array.isArray(payload) ? payload : (Array.isArray(payload?.models) ? payload.models : []);
    const out = [];
    for (const row of rows) {
      if (!row || row.enabled === false || row.enabled === 0) continue;
      if (row.selectable === false) continue;
      if (row.selectable === undefined && (row.available === false || row.coding_capable === false)) continue;
      const provider = providerKey(row.provider_type || row.provider || '');
      const modelId = String(row.model_id || row.modelId || row.id || '').trim();
      const label = modelDisplayLabel(row.display_name || row.name || modelId);
      if (!modelId || !label) continue;
      const catalogId = String(row.catalog_id || row.catalogId || `${provider}:${modelId}`).trim();
      out.push({
        id: catalogId,
        registryId: String(row.registry_id || row.registryId || '').trim(),
        preferredRegistryId: String(row.preferred_registry_id || row.preferredRegistryId || '').trim(),
        modelId,
        label,
        provider,
        providerId: String(row.provider_id || row.providerId || '').trim(),
        providerLabel: row.provider_name || providerLabel(provider) || 'Provider',
        routeMode: String(row.route_mode || row.routeMode || 'policy').trim() || 'policy',
        routeLabel: String(row.route_label || row.routeLabel || '').trim(),
        routeConnectionKind: String(row.route_connection_kind || row.routeConnectionKind || '').trim(),
        availabilityState: String(row.availability_state || row.availabilityState || '').trim(),
        reason: row.coding_reason === 'tools_unverified' ? 'tools unverified' : String(row.coding_reason || row.reason || '').trim(),
        search: memdaModelSearchText(row, label),
      });
    }
    out.sort((a, b) => {
      const providerCmp = memdaModelProviderSort(a.provider) - memdaModelProviderSort(b.provider);
      if (providerCmp) return providerCmp;
      return a.label.localeCompare(b.label);
    });
    return out;
  }

  function selectedMemdaModelIds(card) {
    return {
      modelId: String(card?.memda_model_id || card?.model_id || card?.model || '').trim(),
      provider: providerKey(card?.memda_model_provider || card?.model_provider || card?.modelProvider || card?.providerType || ''),
      registryId: String(card?.model_registry_id || card?.modelRegistryId || '').trim(),
      providerId: String(card?.model_provider_id || card?.modelProviderId || '').trim(),
    };
  }

  function updateModelPickerButtons() {
    const visible = isMemdaCodingSession(state.activeSession);
    const detailVisible = visible && isDetailOpen();
    const fullLabel = visible ? modelButtonLabel(state.activeSession) : 'Choose model';
    const sendModelOption = $('send-model-option');
    if (sendModelOption) {
      sendModelOption.hidden = !detailVisible;
      sendModelOption.disabled = !detailVisible || state.composerSending;
      sendModelOption.title = detailVisible ? `Choose model: ${fullLabel}` : 'Choose model';
      sendModelOption.setAttribute('aria-expanded', detailVisible && state.modelPicker.open ? 'true' : 'false');
      const value = $('send-model-label');
      if (value) value.textContent = detailVisible ? fullLabel : 'Auto model';
    }
    // The MEMDA tab's own composer (#memda-input/#memda-model) is gone —
    // the shared shell owns chat now, so only the session-detail model button remains.
    const detailForm = $('detail-composer');
    if (detailForm) detailForm.classList.remove('has-model-picker');
  }

  function renderModelPickerSheet() {
    const sheet = $('model-picker-sheet');
    const list = $('model-picker-list');
    const current = $('model-picker-current');
    if (!sheet || !list || !current) return;
    sheet.hidden = !state.modelPicker.open;
    updateModelPickerButtons();
    const sessionMode = state.modelPicker.mode === 'session' && !!phoneModelSheet;
    if (phoneModelSheet) phoneModelSheet.chrome(sessionMode);
    if (!state.modelPicker.open) return;
    if (sessionMode) { phoneModelSheet.render(); return; }

    const card = findSession(state.modelPicker.sessionId) || state.activeSession;
    current.textContent = card
      ? `Current: ${modelButtonLabel(card)}`
      : 'Use a specific coding model for this Memda session.';

    $('model-picker-count').textContent = state.modelPicker.loaded ? memdaModelCountLine(state.modelPicker.counts, state.modelPicker.models.length) : '';
    if (state.modelPicker.loading) {
      list.innerHTML = '<div class="model-picker-empty">Loading coding models from Memda...</div>';
      return;
    }
    if (state.modelPicker.error) {
      list.innerHTML = `<div class="model-picker-empty">${esc(state.modelPicker.error)}</div>`;
      return;
    }
    const selected = selectedMemdaModelIds(card);
    const autoSelected = !selected.modelId;
    const models = window.CtmPhoneModelSheet ? window.CtmPhoneModelSheet.filterMemdaModels(state.modelPicker.models, state.modelPicker.query) : state.modelPicker.models;
    const rows = [
      `<button class="model-picker-option" type="button" role="option" aria-selected="${autoSelected ? 'true' : 'false'}" data-model-choice="auto">
        <span class="model-picker-option-main">
          <span class="model-picker-option-title">Auto routing</span>
          <span class="model-picker-option-meta">Let Memda pick the configured coding default</span>
        </span>
        <span class="model-picker-option-check" aria-hidden="true">${autoSelected ? '✓' : ''}</span>
      </button>`,
    ];
    for (const item of models) {
      const isSelected = (!!selected.registryId && (item.id === selected.registryId || item.registryId === selected.registryId || item.preferredRegistryId === selected.registryId))
        || (!!selected.modelId && item.modelId === selected.modelId && (!selected.provider || selected.provider === item.provider));
      const routeHint = item.routeConnectionKind === 'portkey' ? 'Portkey' : item.routeLabel;
      const meta = [item.providerLabel, routeHint, item.reason].filter(Boolean).join(' · ');
      const choiceKey = window.CtmPhoneModelSheet ? window.CtmPhoneModelSheet.memdaPhoneModelKey(item) : String(item.id || item.modelId || '');
      rows.push(`
        <button class="model-picker-option" type="button" role="option" aria-selected="${isSelected ? 'true' : 'false'}" data-model-choice="${esc(choiceKey)}">
          <span class="model-picker-option-main">
            <span class="model-picker-option-title">${esc(item.label)}</span>
            <span class="model-picker-option-meta">${esc(meta || item.modelId)}</span>
          </span>
          <span class="model-picker-option-check" aria-hidden="true">${isSelected ? '✓' : ''}</span>
        </button>
      `);
    }
    list.innerHTML = rows.join('');
  }

  function memdaModelViewCurrent(origin) {
    return Boolean(origin && origin.lease === mobilePrivateLease && privateLeaseCurrent(origin.lease)
      && state.modelPicker.view === origin && state.modelPicker.open && state.modelPicker.mode === 'memda'
      && String(state.modelPicker.sessionId || '') === origin.sessionId
      && isMemdaCodingSession(findSession(origin.sessionId)));
  }

  function captureMemdaModelView(sessionId) {
    const cleanId = String(sessionId || '').trim();
    const lease = mobilePrivateLease;
    if (!cleanId || !privateLeaseCurrent(lease) || !isMemdaCodingSession(findSession(cleanId))) return null;
    return { lease, sessionId: cleanId, agent: 'memda', controller: null, requestSeq: 0 };
  }

  async function loadMemdaPhoneModels(force = false, origin = state.modelPicker.view) {
    if (!memdaModelViewCurrent(origin)) return [];
    if (state.modelPicker.loaded && state.modelPicker.catalogLease === origin.lease && !force) return state.modelPicker.models;
    state.modelPicker.controller?.abort();
    const controller = new AbortController();
    phoneModelRequestControllers.add(controller);
    origin.controller = controller;
    const requestSeq = state.modelPicker.requestSeq + 1;
    origin.requestSeq = requestSeq;
    state.modelPicker.requestSeq = requestSeq;
    state.modelPicker.controller = controller;
    const viewCurrent = () => memdaModelViewCurrent(origin) && state.modelPicker.requestSeq === requestSeq;
    const current = () => viewCurrent()
      && state.modelPicker.controller === controller && !controller.signal.aborted;
    const verifyCurrent = async () => {
      if (!current()) return false;
      const verified = await mobilePrivateStateRuntime?.modelAccess?.verifyCurrent(origin.lease);
      return verified === true && current();
    };
    state.modelPicker.loading = true;
    state.modelPicker.error = '';
    renderModelPickerSheet();
    try {
      let payload;
      let counts = null;
      try {
        if (!current()) return [];
        const paged = await fetchAllModelPages('/api/models/coding-catalog', {
          restartOnInvalidToken: true, token: '', fetchImpl: window.fetch.bind(window), signal: controller.signal, isCurrent: current,
          verifyCurrent,
        });
        if (!current()) return [];
        payload = paged.items;
        counts = paged.first?.counts || null;
      } catch (err) {
        if (!await verifyCurrent() || !current()) return [];
        if (err?.status !== 404) {
          if (err?.status >= 400 && current()) handleMobileAuthError(err);
          throw err;
        }
        if (!current()) return [];
        payload = await api('/api/models/coding-availability', { signal: controller.signal });
        if (!current()) return [];
      }
      if (!current()) return [];
      state.modelPicker.models = normalizeMemdaPhoneModels(payload);
      state.modelPicker.counts = counts;
      state.modelPicker.catalogLease = origin.lease;
      state.modelPicker.loaded = true;
      if (!state.modelPicker.models.length) state.modelPicker.error = 'No coding-capable models are available.';
    } catch (err) {
      if (current()) state.modelPicker.error = err?.message || 'Could not load coding models.';
    } finally {
      if (current()) {
        state.modelPicker.loading = false;
        state.modelPicker.controller = null;
        renderModelPickerSheet();
      }
      phoneModelRequestControllers.delete(controller);
    }
    return viewCurrent() ? state.modelPicker.models : [];
  }

  function openModelPickerForActiveSession(input = composerElement('input')) {
    const card = state.activeSession;
    if (!isMemdaCodingSession(card)) return;
    hideMobileSkillPicker();
    hideSendMenu();
    state.modelPicker.controller?.abort();
    state.modelPicker.open = true;
    state.modelPicker.sessionId = card.id;
    state.modelPicker.inputId = input?.id || '';
    state.modelPicker.view = captureMemdaModelView(card.id);
    state.modelPicker.action = null;
    state.modelPicker.error = '';
    renderModelPickerSheet();
    loadMemdaPhoneModels(false, state.modelPicker.view).catch(() => {});
  }

  function closeModelPicker() {
    state.modelPicker.controller?.abort();
    state.modelPicker.requestSeq += 1;
    state.modelPicker.controller = null;
    state.modelPicker.view = null;
    state.modelPicker.action = null;
    state.modelPicker.open = false;
    state.modelPicker.mode = 'memda';
    state.modelPicker.sessionId = '';
    state.modelPicker.inputId = '';
    phoneModelSheet?.reset();
    renderModelPickerSheet();
  }

  // ---- Claude / Codex: the Lead + Delegate model control ----
  // PHONE = DESKTOP: rows, actions, request states, errors and toasts are CtmSessionModelPicker's
  // (public/js/session-model-picker.js, the module the desktop chip runs); public/m/model-sheet.js
  // only draws them. This file supplies the phone's session lookup, authenticated transport (cookie
  // auth) and toast.
  // Desktop shows the chip only on live tabs. The phone's own notion of a live CTM session is
  // isActiveCtmRuntimeSession (the check detailResumeTarget uses to refuse "resume" on a running tab);
  // deferred, parked and exited cards have no live process to switch.
  function phoneSessionIsLive(card) {
    if (!isActiveCtmRuntimeSession(card) || isDeferredRestoreSession(card)) return false;
    if (/^(parked|exited|deferred)$/.test(String(card.lifecycleState || card.lifecycle_state || '').toLowerCase())) return false;
    return !/exited|closed|stopped/i.test(String(card.status || ''));
  }

  // The lead relaunch parks the session for a few seconds; desktop keeps the chip (and its request note)
  // through it, so the phone keeps the control while the picker module holds an in-flight request.
  function phoneLeadAgent(card) {
    if (!card || card._placeholder || isMemdaOwnedSession(card)) return '';
    if (!phoneSessionIsLive(card) && !window.CtmSessionModelPicker?.hasActiveRequest?.(card.id)) return '';
    if (cardCapabilities(card).terminalInput === false) return '';
    return phoneModelAgent(card);
  }

  function phoneModelAgent(card) {
    if (!card || card._placeholder || isMemdaOwnedSession(card)) return '';
    const types = (window.SessionSearchUtils && SessionSearchUtils.getRecentSessionAgentTypes) ? SessionSearchUtils.getRecentSessionAgentTypes(card) : [];
    return ['claude', 'codex', 'gemini', 'opencode'].includes(types[0]) ? types[0] : '';
  }

  // The phone's conditional model request. The WHOLE orchestration lives beside the private
  // transport whose last gate it arms (public/m/private-api.js); this thin NAMED wrapper exists so the
  // app keeps its own configured dependencies — the authenticated `api`, the shared mutation
  // runner and the scope error — and its existing `host.request` binding.
  async function phoneModelRequest(method, path, body, operation) {
    return CTMMobilePrivateApi.runPhoneModelRequest(
      { api, runQueueBuilderMutation, privateScopeChangedError }, method, path, body, operation);
  }

  function openSessionModelPicker(sessionId, tabId) {
    if (!phoneModelSheet || !phoneLeadAgent(findSession(sessionId))) return;
    state.modelPicker.controller?.abort();
    state.modelPicker.requestSeq += 1;
    state.modelPicker.controller = null;
    state.modelPicker.view = null;
    hideMobileSkillPicker();
    hideSendMenu();
    state.modelPicker.open = true;
    state.modelPicker.mode = 'session';
    state.modelPicker.sessionId = sessionId;
    state.modelPicker.query = ''; state.modelPicker.searchDebounce?.cancel();
    const search = $('model-picker-search');
    if (search) search.value = '';
    phoneModelSheet.open(sessionId, tabId);
    renderModelPickerSheet();
  }

  const phoneModelPicker = window.CtmSessionModelPicker || null;
  const phoneModelSheet = phoneModelPicker && window.CtmPhoneModelSheet ? window.CtmPhoneModelSheet.create({
    $,
    picker: phoneModelPicker,
    findSession,
    agentOf: phoneLeadAgent,
    // The display seam: a CACHE-RESTORED preview (private-cache's own `_fromCachedSnapshot`) still
    // renders its READ-ONLY model label — the phone's last-known health evidence — while every other card
    // keeps today's live action eligibility, and opening the picker stays phoneLeadAgent's call
    // (openSessionModelPicker), so a cached card can never read options, Apply or mutate.
    displayAgentOf: (card) => (!card || card._fromCachedSnapshot !== true ? phoneLeadAgent(card) : phoneModelAgent(card)),
    leadLabel: (card) => modelDisplayLabel(card.model_id || card.model || '') || '(detecting…)',
    getQuery: () => state.modelPicker.query,
    closeSheet: () => closeModelPicker(),
    openSheet: openSessionModelPicker,
    docViewerOpen: () => !!state.docViewer.open,
    isActive: (id) => state.activeSession?.id === id,
  }) : null;
  if (phoneModelPicker) {
    phoneModelPicker.configureHost({
      getPrivateAccess: () => mobilePrivateStateRuntime?.modelAccess || null,
      session: (id) => findSession(id),
      agentOf: phoneModelAgent,
      currentModelOf: (card) => (card ? String(card.model_id || card.model || '') : ''),
      modelSourceOf: (card) => String(card?.model_source || ''),
      modelProviderOf: (card) => String(card?.model_provider || card?.meta?.model_provider || ''),
      leadEffortOf: (card) => String(card?.model_effort || card?.meta?.model_effort || ''),
      modelStateOf: (card) => card?.model_state || card?.modelState || card?.meta?.model_state || null,
      isOnScreen: (id) => state.activeSession?.id === id,
      labelFor: (id) => modelDisplayLabel(id),
      toast: (message) => toast(message),
      repopulate: (id) => phoneModelSheet?.refresh(id),
      request: phoneModelRequest,
      fetchAllModelPages: (path, operation) => fetchAllModelPages(path, {
        restartOnInvalidToken: true, token: operation.token, fetchImpl: operation.fetchImpl,
        signal: operation.signal, isCurrent: operation.isCurrent, verifyCurrent: operation.verifyCurrent,
      }).catch(async (err) => {
        if (!await operation.verifyCurrent()) throw privateScopeChangedError();
        if (operation.isCurrent() && err?.status >= 400) handleMobileAuthError(err);
        throw operation.isCurrent() ? err : privateScopeChangedError();
      }),
    });
  }

  function applyMemdaModelLocally(sessionId, item) {
    if (!sessionId) return;
    const m = item || {};
    const modelId = m.modelId || '';
    const patch = {
      model: modelId,
      model_id: modelId,
      modelProvider: m.provider || '',
      model_provider: m.provider || '',
      model_registry_id: m.routeMode === 'exact' ? (m.registryId || m.preferredRegistryId || '') : '',
      model_provider_id: '',
      model_route_mode: item ? (m.routeMode || 'policy') : '',
      memda_model_id: item ? modelId : null,
      memda_model_provider: item ? m.provider : null,
      model_pinned: !!item,
    };
    const idx = findSessionIndex(sessionId);
    if (idx >= 0) state.sessions[idx] = { ...state.sessions[idx], ...patch };
    if (state.activeSession && (state.activeSession.id === sessionId || state.activeSession.sessionId === sessionId)) {
      state.activeSession = { ...state.activeSession, ...patch };
    }
    persistSessionSnapshot();
    updateModelPickerButtons();
  }

  function appendMemdaModelSelection(body, card) {
    if (!body || !card) return body;
    const selected = selectedMemdaModelIds(card);
    if (selected.modelId) {
      body.model_id = selected.modelId;
      body.model = selected.modelId;
      body.model_provider = selected.provider || '';
      body.provider = selected.provider || '';
      body.model_registry_id = selected.registryId || '';
      body.model_provider_id = selected.providerId || '';
      body.model_route_mode = card.model_route_mode || card.modelRouteMode || 'policy';
      body.modelPinned = true;
      body.allowProviderFallback = false;
    }
    return body;
  }

  async function chooseMemdaPhoneModel(choice) {
    const origin = state.modelPicker.view;
    if (!memdaModelViewCurrent(origin)) return false;
    const sessionId = origin.sessionId;
    const selected = choice === 'auto' || !window.CtmPhoneModelSheet ? null : window.CtmPhoneModelSheet.memdaPhoneModelByKey(state.modelPicker.models, choice);
    if (choice !== 'auto' && !selected) return false;
    const item = selected ? {
      label: String(selected.label || ''), modelId: String(selected.modelId || ''), provider: String(selected.provider || ''),
      registryId: String(selected.registryId || ''), preferredRegistryId: String(selected.preferredRegistryId || ''),
      providerId: String(selected.providerId || ''), routeMode: String(selected.routeMode || 'policy'),
    } : null;
    const action = { origin, lease: origin.lease, sessionId, token: {} };
    state.modelPicker.action = action;
    const actionCurrent = () => memdaModelViewCurrent(origin) && state.modelPicker.action === action
      && privateLeaseCurrent(action.lease) && action.sessionId === origin.sessionId;
    if (!actionCurrent()) return false;
    const input = $(state.modelPicker.inputId) || composerElement('input');
    try {
      setComposerStatus('Saving model for this session...', '', input);
      const body = {
        session_id: sessionId,
        model_id: item ? item.modelId : '',
        model_provider: item ? item.provider : '',
        model_registry_id: item && item.routeMode === 'exact' ? (item.registryId || item.preferredRegistryId || '') : '',
        model_provider_id: '',
        scope: 'session',
        pinned: !!item,
      };
      if (!actionCurrent()) return false;
      await sendRemoteMessage('memda.set_model', body);
      if (!actionCurrent()) return false;
      applyMemdaModelLocally(sessionId, item);
      setComposerStatus(item ? `Model set to ${item.label}.` : 'Model reset to auto routing.', 'ok', input);
      closeModelPicker();
      return true;
    } catch (err) {
      if (!actionCurrent()) return false;
      state.modelPicker.error = remoteSendErrorMessage(err);
      renderModelPickerSheet();
      setComposerStatus(state.modelPicker.error, 'error', input);
      return false;
    } finally {
      if (actionCurrent()) state.modelPicker.action = null;
    }
  }

  function formatBytes(bytes) {
    const value = Number(bytes) || 0;
    if (value < 1024) return `${value} B`;
    if (value < 1024 * 1024) return `${Math.round(value / 1024)} KB`;
    return `${(value / (1024 * 1024)).toFixed(value < 10 * 1024 * 1024 ? 1 : 0)} MB`;
  }

  function sanitizeAttachmentFilename(name, fallback) {
    const clean = String(name || fallback || 'phone-attachment')
      .trim()
      .replace(/[\\/:*?"<>|\u0000-\u001f]+/g, '-')
      .replace(/\s+/g, ' ')
      .slice(0, 120);
    return clean || fallback || 'phone-attachment';
  }

  function mobileImageUrl(filename) {
    return '/api/images/file/' + encodeURIComponent(filename || '');
  }

  function attachmentKindForFile(file, requestedKind) {
    if (requestedKind === 'image' || /^image\//i.test(file?.type || '')) return 'image';
    return 'file';
  }

  function imageExtensionForMime(mimeType) {
    if (window.CTMImage && typeof window.CTMImage.extensionForMime === 'function') {
      return window.CTMImage.extensionForMime(mimeType);
    }
    const type = String(mimeType || '').toLowerCase();
    if (type.includes('jpeg') || type.includes('jpg')) return '.jpg';
    if (type.includes('webp')) return '.webp';
    if (type.includes('gif')) return '.gif';
    if (type.includes('heic')) return '.heic';
    if (type.includes('heif')) return '.heif';
    if (type.includes('bmp')) return '.bmp';
    if (type.includes('tiff')) return '.tiff';
    return '.png';
  }

  const MOBILE_IMAGE_FILENAME_RE = /\.(?:png|jpe?g|gif|webp|heic|heif|bmp|tiff?)(?:[?#].*)?$/i;
  const MOBILE_DATA_IMAGE_RE = /data:image\/(?:png|jpe?g|webp|gif);base64,[A-Za-z0-9+/=]+/ig;

  function imageMimeFromFilename(name) {
    const value = String(name || '').toLowerCase();
    if (/\.jpe?g(?:[?#].*)?$/.test(value)) return 'image/jpeg';
    if (/\.webp(?:[?#].*)?$/.test(value)) return 'image/webp';
    if (/\.gif(?:[?#].*)?$/.test(value)) return 'image/gif';
    if (/\.bmp(?:[?#].*)?$/.test(value)) return 'image/bmp';
    if (/\.tiff?(?:[?#].*)?$/.test(value)) return 'image/tiff';
    if (/\.heif(?:[?#].*)?$/.test(value)) return 'image/heif';
    if (/\.heic(?:[?#].*)?$/.test(value)) return 'image/heic';
    return 'image/png';
  }

  function clipboardFileLooksLikeImage(file) {
    if (!file) return false;
    if (/^image\//i.test(file.type || '')) return true;
    return MOBILE_IMAGE_FILENAME_RE.test(String(file.name || ''));
  }

  function namedClipboardImageFile(file, index) {
    if (!file) return null;
    const type = file.type || imageMimeFromFilename(file.name);
    if (String(file.name || '').trim() && file.type) return file;
    const name = `pasted-image-${Date.now()}-${index}${imageExtensionForMime(type)}`;
    try {
      return new File([file], String(file.name || '').trim() || name, { type, lastModified: file.lastModified || Date.now() });
    } catch {
      return file;
    }
  }

  function clipboardString(clipboardData, type) {
    try { return clipboardData?.getData(type) || ''; } catch { return ''; }
  }

  function clipboardHasImageSignal(clipboardData) {
    if (!clipboardData) return false;
    const items = Array.from(clipboardData.items || []);
    const files = Array.from(clipboardData.files || []);
    if (items.some((item) => /^image\//i.test(item?.type || ''))) return true;
    if (items.some((item) => String(item?.kind || '').toLowerCase() === 'file' && !String(item?.type || '').trim())) return true;
    if (files.some((file) => clipboardFileLooksLikeImage(file))) return true;
    const html = clipboardString(clipboardData, 'text/html');
    if (/<img\b|data:image\//i.test(html)) return true;
    const text = clipboardString(clipboardData, 'text/plain');
    return /data:image\//i.test(text);
  }

  function imageFileFromDataUrl(dataUrl, index) {
    const match = /^data:(image\/(?:png|jpe?g|webp|gif));base64,([A-Za-z0-9+/=]+)$/i.exec(String(dataUrl || '').trim());
    if (!match) return null;
    const mime = match[1].toLowerCase() === 'image/jpg' ? 'image/jpeg' : match[1].toLowerCase();
    const estimatedBytes = Math.floor(match[2].length * 3 / 4);
    if (estimatedBytes > MOBILE_ATTACHMENT_MAX_BYTES) return null;
    try {
      const binary = atob(match[2]);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
      return new File([bytes], `pasted-image-${Date.now()}-${index}${imageExtensionForMime(mime)}`, { type: mime });
    } catch {
      return null;
    }
  }

  function clipboardDataUrlImageFiles(clipboardData) {
    const seen = new Set();
    const files = [];
    const sources = [
      clipboardString(clipboardData, 'text/html'),
      clipboardString(clipboardData, 'text/plain'),
    ];
    for (const source of sources) {
      const matches = String(source || '').match(MOBILE_DATA_IMAGE_RE) || [];
      for (const dataUrl of matches) {
        if (seen.has(dataUrl)) continue;
        seen.add(dataUrl);
        const file = imageFileFromDataUrl(dataUrl, files.length + 1);
        if (file) files.push(file);
      }
    }
    return files;
  }

  function clipboardImageFiles(clipboardData) {
    if (!clipboardData) return [];
    const seen = new Set();
    const out = [];
    const addFile = (file) => {
      if (!clipboardFileLooksLikeImage(file)) return;
      const key = [file.name || '', file.type || '', file.size || 0].join(':');
      if (seen.has(key)) return;
      seen.add(key);
      const named = namedClipboardImageFile(file, out.length + 1);
      if (named) out.push(named);
    };
    for (const item of Array.from(clipboardData.items || [])) {
      if (String(item?.kind || '').toLowerCase() !== 'file' && !/^image\//i.test(item?.type || '')) continue;
      try { addFile(item.getAsFile && item.getAsFile()); } catch { /* expected: clipboard file handles can be invalidated by the browser */ }
    }
    for (const file of Array.from(clipboardData.files || [])) addFile(file);
    if (!out.length) out.push(...clipboardDataUrlImageFiles(clipboardData));
    return out;
  }

  function mobileAttachmentReference(attachment, index) {
    const kind = attachment.kind === 'image' ? 'Image' : 'File';
    const ref = String(attachment.path || attachment.url || attachment.filename || attachment.originalName || '')
      .replace(/\\/g, '\\\\')
      .replace(/"/g, '\\"');
    return `[${kind} #${index + 1}: "${ref}"]`;
  }

  function buildComposerTransportText(text, attachments) {
    return CtmPhoneComposerImages.outboundText(text, attachments);
  }

  function clearComposerAttachments() {
    for (const item of state.composerAttachments) {
      if (item.previewUrl) {
        try { URL.revokeObjectURL(item.previewUrl); } catch { /* expected: preview URLs may already be revoked */ }
      }
    }
    state.composerAttachments = [];
    CtmPhoneComposerImages.reset();
    renderComposerAttachments();
    updateComposerState();
  }

  function clearComposerText(input = composerElement('input')) {
    if (!input) return;
    setComposerText('', { input });
    state.promptHistory.index = -1; state.promptHistory.draft = '';
    updatePromptHistoryStrip({ hide: true });
    autoSizeComposer(input);
    setComposerStatus('', '', null, { releaseClaim: true }); // The user's Clear button releases the claim
    hideMobileSkillPicker();
    hideSendMenu();
    updateComposerState(input);
  }

  const privateHistorySkillActions = window.CTMMobilePrivateHistorySkillActions.createPrivateHistorySkillActions({
    state, captureLease: () => mobilePrivateLease, isCurrent: privateLeaseCurrent, api, privateScopeChangedError,
    messageText, getElementById: $, document,
    getComposerInput: () => composerElement('input'),
    getComposerText, getComposerSelection, setComposerText, setComposerStatus, setControlStatus,
    updateComposerState, autoSizeComposer, hideSendMenu,
    getActiveElement: () => document.activeElement,
    findSkillTriggerInText, applySkillCompletionToText, mobileSkillAutocompletePath, sanitizeSkillName,
    getSkillPickerElement: (input) => composerElement('picker', input),
    getSkillTargetForInput: () => state.activeSession,
    isComposerInputCurrent: (input) => {
      if (!input || composerElement('input') !== input) return false;
      return input.id === 'detail-input' && isDetailOpen() && state.activeSession?.id === state.detail.sessionId;
    },
    isHistorySessionCurrent: (_input, sessionId) =>
      isDetailOpen() && state.activeSession?.id === sessionId && state.detail.sessionId === sessionId,
  });

  function resetPromptHistory(sessionId) { return privateHistorySkillActions.resetPromptHistory(sessionId); }
  function seedPromptHistoryFromTimeline() { return privateHistorySkillActions.seedPromptHistoryFromTimeline(); }
  function warmPromptHistory(card, options = {}) { return privateHistorySkillActions.warmPromptHistory(card, options); }
  function updatePromptHistoryStrip(options = {}) { return privateHistorySkillActions.updatePromptHistoryStrip(options); }
  function finishPromptHistoryEditing() { return privateHistorySkillActions.finishPromptHistoryEditing(); }
  function closePromptHistoryStrip() { return privateHistorySkillActions.closePromptHistoryStrip(); }
  function setComposerTextFromHistory(text, options = {}) { return privateHistorySkillActions.setComposerTextFromHistory(text, options); }
  function applyPromptHistoryNavigation(direction) { return privateHistorySkillActions.applyPromptHistoryNavigation(direction); }
  function sendPromptHistoryToSession(direction) { return privateHistorySkillActions.sendPromptHistoryToSession(direction); }

  function renderComposerAttachments(input = null) {
    const box = composerElement('attachments', input);
    if (!box) return;
    if (!state.composerAttachments.length) {
      box.hidden = true;
      box.innerHTML = '';
      return;
    }
    box.hidden = false;
    box.innerHTML = CtmPhoneComposerImages.orderChips(getComposerText(), state.composerAttachments).map((attachment) => {
      const icon = attachment.kind === 'image' ? '▧' : '▤';
      const status = String(attachment.status || 'ready');
      const label = String(attachment.label || '');
      const display = label ? label.slice(1, -1) : (attachment.originalName || attachment.filename || 'Attachment');
      const preview = attachment.previewUrl
        ? `<img src="${esc(attachment.previewUrl)}" alt="">`
        : `<span aria-hidden="true">${icon}</span>`;
      const normalized = attachment.resizedForProvider ? ' · optimized' : '';
      const stateLabel = status === 'ready'
        ? `${attachment.kind === 'image' ? 'Image' : 'File'} · ${formatBytes(attachment.size || attachment.uploadSize || 0)}${normalized}`
        : status === 'failed'
          ? (attachment.error || 'Upload failed')
          : status === 'uploading' && Number.isFinite(attachment.progress)
            ? `Uploading ${Math.round(attachment.progress * 100)}%`
            : status.charAt(0).toUpperCase() + status.slice(1);
      const retry = status === 'failed' && attachment._uploadFile
        ? `<button class="attachment-retry" type="button" data-attachment-retry="${esc(attachment.id)}">Retry</button>`
        : '';
      return `
        <div class="attachment-chip" data-attachment-id="${esc(attachment.id)}" data-status="${esc(status)}" aria-label="${esc(`${display}, ${status}`)}">
          <span class="attachment-chip-preview">${preview}</span>
          <span class="attachment-chip-main">
            <span class="attachment-chip-title">${esc(label || display)}</span>
            <span class="attachment-chip-meta">${esc(stateLabel)}</span>
          </span>
          ${retry}
          <button class="attachment-remove" type="button" data-attachment-remove="${esc(attachment.id)}" aria-label="Remove ${esc(display)}">×</button>
        </div>
      `;
    }).join('');
  }

  function removeComposerAttachment(id) {
    const labeled = state.composerAttachments.find((item) => String(item.id) === String(id) && item.label);
    if (labeled) return CtmPhoneComposerImages.removeLabel(composerElement('input'), labeled.label);
    const next = [];
    for (const item of state.composerAttachments) {
      if (String(item.id) === String(id)) {
        if (item.previewUrl) {
          try { URL.revokeObjectURL(item.previewUrl); } catch { /* expected: preview URLs may already be revoked */ }
        }
      } else {
        next.push(item);
      }
    }
    state.composerAttachments = next;
    renderComposerAttachments();
    updateComposerState();
    if (next.length) setAttachmentComposerStatus(`${next.length} attachment${next.length === 1 ? '' : 's'} ready.`, 'ok');
    else setComposerStatus('', '');
  }

  async function normalizeAttachmentBlob(file, kind, filename) {
    if (kind === 'image' && window.CTMImage && typeof window.CTMImage.normalizeForProvider === 'function') {
      return window.CTMImage.normalizeForProvider(file, { filename });
    }
    return { blob: file, filename, mimeType: file.type || 'application/octet-stream', resized: false };
  }

  async function uploadMobileAttachment(attachment, index) {
    const lease = mobilePrivateLease;
    if (!mobilePrivateReady || !privateLeaseCurrent(lease) || !state.composerAttachments.includes(attachment)) throw privateScopeChangedError();
    const file = attachment._uploadFile;
    if (!file) throw new Error('The original attachment is no longer available. Reattach it.');
    const requestedKind = attachment.kind;
    const kind = attachmentKindForFile(file, requestedKind);
    const fallback = kind === 'image' ? `phone-image-${Date.now()}-${index}.png` : `phone-file-${Date.now()}-${index}`;
    const safeName = sanitizeAttachmentFilename(file.name, fallback);
    let normalized = null;
    const controller = new AbortController(); privateRequestControllers.add(controller);
    attachment.status = 'queued';
    attachment.progress = 0;
    attachment.error = '';
    renderComposerAttachments();
    const initialParams = new URLSearchParams({ kind, filename: safeName });
    if (state.activeSession?.id) initialParams.set('session_id', String(state.activeSession.id)); // The open session's id rides the upload so a box-owned session's bytes land on the box; Memda chat sends none
    const data = await window.CTMUploader.upload({
      url: `/api/mobile/attachments/upload?${initialParams.toString()}`,
      method: 'POST',
      headers: { 'Content-Type': file.type || 'application/octet-stream' },
      body: file,
      requestId: attachment.requestId,
      signal: controller.signal,
      onChange: (uploadState) => {
        if (!privateLeaseCurrent(lease) || !state.composerAttachments.includes(attachment)) return;
        attachment.requestId = uploadState.requestId || attachment.requestId;
        attachment.status = uploadState.status;
        attachment.progress = uploadState.progress;
        attachment.error = uploadState.reason || '';
        renderComposerAttachments();
        updateComposerState();
      },
      normalize: async () => {
        normalized = await normalizeAttachmentBlob(file, kind, safeName);
        if (!privateLeaseCurrent(lease) || !state.composerAttachments.includes(attachment)) throw privateScopeChangedError();
        const blob = normalized.blob || file;
        if (blob.size > MOBILE_ATTACHMENT_MAX_BYTES) {
          throw new Error(`${safeName} is ${formatBytes(blob.size)}. CTM accepts attachments up to ${formatBytes(MOBILE_ATTACHMENT_MAX_BYTES)}.`);
        }
        const uploadName = sanitizeAttachmentFilename(normalized.filename || safeName, fallback);
        const params = new URLSearchParams({ kind, filename: uploadName });
        if (state.activeSession?.id) params.set('session_id', String(state.activeSession.id)); // Same session as the first URL
        return {
          url: `/api/mobile/attachments/upload?${params.toString()}`,
          headers: { 'Content-Type': normalized.mimeType || file.type || 'application/octet-stream' },
          body: blob,
        };
      },
    }).finally(() => privateRequestControllers.delete(controller));
    if (!privateLeaseCurrent(lease) || !state.composerAttachments.includes(attachment)) return null;
    if (!data?.filename) throw new Error(data?.error || data?.message || 'Attachment upload failed.');
    normalized = normalized || { blob: file, filename: safeName, mimeType: file.type || 'application/octet-stream' };
    const uploadBlob = normalized.blob || file;
    Object.assign(attachment, {
      imageId: data.id || null,
      kind,
      originalName: safeName,
      filename: data.filename,
      path: data.path || '',
      url: mobileImageUrl(data.filename),
      mimeType: normalized.mimeType || file.type || 'application/octet-stream',
      size: file.size || uploadBlob.size || 0,
      uploadSize: uploadBlob.size || file.size || 0,
      resizedForProvider: !!normalized.resized,
      status: 'ready',
      progress: 1,
      error: '',
    });
    delete attachment._uploadFile;
    renderComposerAttachments();
    updateComposerState();
    return attachment;
  }

  async function attachMobileFiles(files, requestedKind, labels) {
    const lease = mobilePrivateLease;
    if (!mobilePrivateReady || !privateLeaseCurrent(lease)) return;
    const list = Array.from(files || []).filter(Boolean);
    if (!list.length) return;
    // Phone parity: refuse the image attach BEFORE any upload, and say why.
    if (requestedKind === 'image' && !sessionImageAttachAllowed(state.activeSession)) {
      setAttachmentComposerStatus(MOBILE_IMAGE_ATTACH_UNAVAILABLE, 'error', composerElement('input'));
      return;
    }
    const sessionId = state.activeSession?.id || '';
    const statusInput = composerElement('input');
    setAttachmentComposerStatus(`Attaching ${list.length} item${list.length === 1 ? '' : 's'}...`, '', statusInput);
    const pending = list.map((file, index) => ({
      id: `att-${++state.attachmentSeq}`,
      kind: attachmentKindForFile(file, requestedKind),
      originalName: sanitizeAttachmentFilename(file.name, requestedKind === 'image' ? 'phone-image.png' : 'phone-attachment.bin'),
      label: (Array.isArray(labels) ? labels[index] : '') || '',
      size: file.size || 0,
      status: 'queued',
      progress: 0,
      error: '',
      requestId: globalThis.crypto && typeof globalThis.crypto.randomUUID === 'function' ? globalThis.crypto.randomUUID() : `mobile-upload-${Date.now()}-${Math.random().toString(16).slice(2)}`,
      _uploadFile: file,
      previewUrl: attachmentKindForFile(file, requestedKind) === 'image' ? URL.createObjectURL(file) : '',
    }));
    state.composerAttachments.push(...pending);
    renderComposerAttachments();
    updateComposerState();
    const failures = [];
    await Promise.all(pending.map(async (attachment, index) => {
      try {
        await uploadMobileAttachment(attachment, index + 1);
      } catch (err) {
        if (!privateLeaseCurrent(lease) || !state.composerAttachments.includes(attachment)) return;
        attachment.status = 'failed';
        attachment.error = err?.message || String(err || 'Upload failed.');
        attachment.progress = 0;
        failures.push(err?.message || String(err || 'Upload failed.'));
        renderComposerAttachments();
        updateComposerState();
      }
    }));
    if (!privateLeaseCurrent(lease)) return;
    if (state.activeSession?.id !== sessionId) {
      const staleIds = new Set(pending.map((item) => item.id)); state.composerAttachments = state.composerAttachments.filter((item) => !staleIds.has(item.id));
      for (const item of pending) if (item.previewUrl) { try { URL.revokeObjectURL(item.previewUrl); } catch { /* expected: preview URLs may already be revoked */ } }
      renderComposerAttachments(); updateComposerState(); setComposerStatus('', '', statusInput);
      return;
    }
    renderComposerAttachments();
    updateComposerState();
    if (failures.length) setAttachmentComposerStatus(failures[0], 'error', statusInput);
    else {
      const names = pending.map((item) => item.originalName).join(', ');
      setAttachmentComposerStatus(`Attached ${names}.`, 'ok', statusInput);
    }
  }

  async function retryMobileAttachment(id) {
    const lease = mobilePrivateLease;
    if (!mobilePrivateReady || !privateLeaseCurrent(lease)) return;
    const attachment = state.composerAttachments.find((item) => String(item.id) === String(id));
    if (!attachment || attachment.status !== 'failed' || !attachment._uploadFile) return;
    try {
      await uploadMobileAttachment(attachment, state.composerAttachments.indexOf(attachment) + 1);
      if (!privateLeaseCurrent(lease) || !state.composerAttachments.includes(attachment)) return;
      setAttachmentComposerStatus(`Attached ${attachment.originalName}.`, 'ok');
    } catch (err) {
      if (!privateLeaseCurrent(lease) || !state.composerAttachments.includes(attachment)) return;
      attachment.status = 'failed';
      attachment.error = err?.message || 'Upload failed.';
      renderComposerAttachments();
      updateComposerState();
      setAttachmentComposerStatus(attachment.error, 'error');
    }
  }

  function triggerAttachmentInput(kind) {
    hideSendMenu();
    const input = kind === 'image' ? $('detail-image-input') : $('detail-file-input');
    input?.click();
  }

  function sessionDeepLinkUrl(card = state.activeSession) {
    const id = String(card?.id || '').trim();
    if (!id) return '';
    const url = new URL(window.location.href);
    url.pathname = '/m/';
    url.search = '';
    url.hash = `agent/${encodeURIComponent(id)}`;
    return url.toString();
  }

  async function copyTextToClipboard(text, origin = captureDetailControlOrigin(state.activeSession), input = composerElement('input')) {
    const current = () => Boolean(origin && input && detailControlOriginCurrent(origin)
      && composerElement('input') === input);
    if (!current()) return false;
    // One clipboard writer — CtmClientPlatform.copyText owns the async API then the
    // hidden-textarea execCommand fallback this file used to keep locally. The rejection is preserved
    // so the caller keeps its own "Could not copy session URL." status.
    const result = await CtmClientPlatform.copyText(text, undefined, current);
    if (!result || !result.ok) throw new Error((result && result.error) || 'copy_failed');
    return current();
  }

  async function copySessionUrlFromMenu() {
    const origin = captureDetailControlOrigin(state.activeSession);
    const input = composerElement('input');
    const current = () => Boolean(origin && input && detailControlOriginCurrent(origin)
      && composerElement('input') === input);
    if (!current()) return;
    const url = sessionDeepLinkUrl();
    hideSendMenu();
    if (!url) {
      if (current()) setComposerStatus('No session URL available.', 'error');
      return;
    }
    try {
      const copied = await copyTextToClipboard(url, origin, input);
      if (copied && current()) setComposerStatus('Session URL copied.', 'ok');
    } catch (_) {
      if (current()) setComposerStatus('Could not copy session URL.', 'error');
    }
  }

  function updateComposerState(input = composerElement('input')) {
    const surface = activeComposerSurface(input);
    const button = composerElement('send', input);
    if (!input || !button) return;
    const text = getComposerText(input);
    applyComposerTextAssistMode(input);
    const hasText = !!text.trim();
    const hasAttachments = state.composerAttachments.length > 0;
    const attachmentBlocked = state.composerAttachments.some((item) => item.status !== 'ready');
    const canMenu = !!state.activeSession;
    const canTerminalControl = isTerminalControlSession(state.activeSession);
    const holdOnly = !hasText && !hasAttachments && canMenu;
    const menuOpen = !$('send-menu')?.hidden;
    if (surface === 'detail') {
      button.disabled = state.composerSending || state.controlSending || attachmentBlocked
        || !state.activeSession || (!hasText && !hasAttachments && !canMenu);
      button.classList.toggle('hold-only', holdOnly && !button.disabled);
      button.setAttribute('aria-haspopup', canMenu ? 'menu' : 'false');
      button.setAttribute('aria-expanded', canMenu && menuOpen ? 'true' : 'false');
      button.setAttribute('aria-label', state.composerSending ? 'Sending' : (canMenu ? 'Send. Long press for session options.' : 'Send'));
      button.title = canMenu ? 'Send. Long press for session options.' : 'Send';
    } else {
      button.disabled = state.composerSending || attachmentBlocked || !state.activeSession || (!hasText && !hasAttachments);
      button.classList.remove('hold-only');
      button.setAttribute('aria-haspopup', 'false');
      button.setAttribute('aria-expanded', 'false');
      button.setAttribute('aria-label', state.composerSending ? 'Sending to Memda' : 'Send to Memda');
      button.title = 'Send to Memda';
    }
    updateModelPickerButtons();
    const clear = composerElement('clear', input);
    if (clear) {
      clear.hidden = text.length === 0;
      clear.disabled = state.composerSending;
    }
    const escapeOption = $('send-esc-option');
    if (escapeOption) escapeOption.disabled = state.controlSending || !canTerminalControl;
    document.querySelectorAll('[data-send-menu-control]').forEach((option) => {
      option.disabled = state.controlSending || !canMenu;
    });
    document.querySelectorAll('[data-send-menu-copy]').forEach((option) => {
      option.disabled = !state.activeSession;
    });
    document.querySelectorAll('[data-send-menu-queue]').forEach((option) => {
      option.disabled = state.composerSending || !state.activeSession;
    });
    document.querySelectorAll('[data-send-menu-attach]').forEach((option) => {
      const attachAllowed = option.dataset.sendMenuAttach !== 'image' || sessionImageAttachAllowed(state.activeSession); // The image option is capability-gated
      option.disabled = state.composerSending || !state.activeSession || !attachAllowed; if (option.dataset.sendMenuAttach === 'image') option.title = attachAllowed ? 'Attach image' : MOBILE_IMAGE_ATTACH_UNAVAILABLE;
    });
    document.querySelectorAll('[data-memda-attach]').forEach((option) => {
      option.disabled = state.composerSending || !state.activeSession;
    });
    if (surface !== 'detail' || !canMenu) hideSendMenu();
  }

  function normalizeSkillAgent(value) {
    const text = String(value || '').toLowerCase();
    if (/claude/.test(text)) return 'claude';
    if (/codex/.test(text)) return 'codex';
    if (/gemini/.test(text)) return 'gemini';
    if (/opencode|open-code/.test(text)) return 'opencode';
    // The command word (never a substring such as `/x/dshell`).
    if (/^(?:\S*\/)?dsh(?:\s|$)/.test(text) || /deepseek/.test(text)) return 'dsh';
    if (/(?:memda)/.test(text)) return 'memda';
    return text.trim();
  }

  function sanitizeSkillName(value) {
    const name = String(value || '').trim().replace(/^[$/]+/, '');
    return /^[A-Za-z0-9_.:-]+$/.test(name) ? name : '';
  }

  function normalizeMobileSkillItems(payload) { return privateHistorySkillActions.normalizeMobileSkillItems(payload); }

  function findSkillTriggerInText(value, selectionStart, selectionEnd) {
    const text = String(value || '');
    const start = Number.isFinite(selectionStart) ? selectionStart : text.length;
    const end = Number.isFinite(selectionEnd) ? selectionEnd : start;
    if (start !== end || start < 0 || start > text.length) return null;
    const before = text.slice(0, start);
    const slashIdx = before.lastIndexOf('/');
    const dollarIdx = before.lastIndexOf('$');
    const idx = Math.max(slashIdx, dollarIdx);
    if (idx < 0) return null;
    const trigger = idx === dollarIdx ? '$' : '/';
    if (idx > 0 && !/\s/.test(before[idx - 1])) return null;
    const query = before.slice(idx + 1);
    if (/\s/.test(query)) return null;
    if (!/^[A-Za-z0-9_.:-]*$/.test(query)) return null;
    return { trigger, start: idx, end: start, query };
  }

  function applySkillCompletionToText(value, triggerInfo, item) {
    const text = String(value || '');
    const name = sanitizeSkillName(item?.name || item);
    if (!name || !triggerInfo) return null;
    const trigger = triggerInfo.trigger === '$' ? '$' : '/';
    const start = Math.max(0, Math.min(text.length, triggerInfo.start));
    const end = Math.max(start, Math.min(text.length, triggerInfo.end));
    let after = text.slice(end);
    if (/^\s/.test(after)) after = after.slice(1);
    const replacement = `${trigger}${name} `;
    const nextValue = text.slice(0, start) + replacement + after;
    return {
      value: nextValue,
      cursor: start + replacement.length,
    };
  }

  function mobileSkillAutocompletePath(query, sessionLike = null) {
    const params = new URLSearchParams();
    const card = sessionLike || state.activeSession || {};
    params.set('q', query || '');
    const agent = normalizeSkillAgent(card.agent || card.provider || '');
    const cwd = card.cwd || card.project || card.projectPath || '';
    if (agent) params.set('agent', agent);
    if (cwd) params.set('cwd', cwd);
    // A session on another machine gets that machine's skill list.
    if (card.id) params.set('sessionId', String(card.id));
    return `/api/skills/autocomplete?${params.toString()}`;
  }

  function mobileSkillIntentPath(intent, sessionLike = null) {
    const params = new URLSearchParams();
    const card = sessionLike || state.activeSession || {};
    params.set('intent', intent || '');
    const agent = normalizeSkillAgent(card.agent || card.provider || '');
    const cwd = card.cwd || card.project || card.projectPath || '';
    if (agent) params.set('agent', agent);
    if (cwd) params.set('cwd', cwd);
    return `/api/skills/resolve-intent?${params.toString()}`;
  }

  function hideMobileSkillPicker() { return privateHistorySkillActions.hideMobileSkillPicker(); }
  function renderMobileSkillPicker() { return privateHistorySkillActions.renderMobileSkillPicker(); }
  function updateMobileSkillPicker(input) { return privateHistorySkillActions.updateMobileSkillPicker(input); }
  function selectMobileSkillItem(index, control = null) { return privateHistorySkillActions.selectMobileSkillItem(index, control); }
  function handleMobileSkillKeydown(event, input) { return privateHistorySkillActions.handleMobileSkillKeydown(event, input); }

  function handleComposerKeydown(event) {
    const input = isComposerEditor(event.currentTarget) ? event.currentTarget : event.target;
    if (handleMobileSkillKeydown(event, input)) return;
    if (CtmPhoneComposerImages.onKeyDown(event)) return;
    // An Enter that confirms an IME candidate (iPad/Android keyboards too) composes
    // text — it must not submit. keyCode 229 covers Safari's post-composition keydown.
    if (CtmClientPlatform.isImeComposing(event)) return;
    if (event.key !== 'Enter') return;
    event.preventDefault();
    if (event.metaKey || event.ctrlKey) {
      input?.closest?.('form')?.requestSubmit();
      return;
    }
    insertComposerText('\n', input);
  }

  function handleComposerBeforeInput(event) {
    const input = isComposerEditor(event.currentTarget) ? event.currentTarget : event.target;
    if (event.inputType !== 'insertParagraph' && event.inputType !== 'insertLineBreak') return;
    event.preventDefault();
    insertComposerText('\n', input);
  }

  function handleComposerPaste(event) {
    const input = isComposerEditor(event.currentTarget)
      ? event.currentTarget
      : eventPathClosest(event, '.composer-editor');
    if (!isComposerEditor(input)) return;
    const imageFiles = clipboardImageFiles(event.clipboardData);
    const hasImageSignal = imageFiles.length > 0 || clipboardHasImageSignal(event.clipboardData);
    const text = clipboardString(event.clipboardData, 'text/plain');
    const textLooksImageOnly = /^\s*(?:data:image\/|(?:https?:\/\/[^\s"'<>[\]]+\/)?\/?api\/images\/file\/)/i.test(text);
    const textToInsert = hasImageSignal && textLooksImageOnly ? '' : text;
    if (!hasImageSignal && !text) return;
    event.preventDefault();
    event.stopPropagation();
    if (textToInsert) insertComposerText(textToInsert, input);
    if (imageFiles.length) {
      hideMobileSkillPicker();
      hideSendMenu();
      attachMobileFiles(imageFiles, 'image', CtmPhoneComposerImages.insertAtCaret(input, imageFiles.length)).catch((err) => {
        setComposerStatus(err?.message || 'Image paste failed.', 'error', input);
      });
    } else if (hasImageSignal) {
      setComposerStatus('Image paste blocked: iPadOS did not expose an image file. Use Attach image for this photo.', 'error', input);
    }
  }

  function containDetailScrollEvent(event) {
    if (!$('detail-view')?.classList.contains('active')) return;
    event.stopPropagation();
  }

  // The server flags a rejected send with activate_required when the target is a deferred
  // (asleep) session that the phone can revive. Detect it across the nested envelope shape.
  function remoteErrorRequiresActivation(err) {
    const payload = err?.payload || {};
    const result = payload?.result?.result || payload?.result || payload || {};
    return result?.activate_required === true || result?.restore_deferred === true
      || payload?.activate_required === true || payload?.restore_deferred === true;
  }

  // The server's refusal codes for approval.respond, each with the one sentence the phone shows. The
  // sentence comes from public/m/delivery-status-copy.js so it names the session's own machine;
  // approval_gone names no machine at all.
  function approvalOutcomeMessage(code, sessionId) {
    switch (String(code || '')) {
      case 'approval_superseded': return deliveryCopy('approval_outcome', deliveryTarget(sessionId), { variant: 'superseded' });
      case 'approval_gone': return 'This request expired before your answer arrived.';
      case 'approval_decision_conflict': return deliveryCopy('approval_outcome', deliveryTarget(sessionId), { variant: 'conflict' });
      case 'invalid_approval_request': return deliveryCopy('approval_outcome', deliveryTarget(sessionId), { variant: 'invalid' });
      case 'approval_unverified': return deliveryCopy('approval_outcome', deliveryTarget(sessionId), { variant: 'unverified' });
      default: return '';
    }
  }

  function remoteSendErrorMessage(err) {
    const payload = err?.payload || {};
    const code = responseErrorCode(payload, err?.code || err?.message || '');
    const authCode = responseAuthErrorCode(payload, err?.code || err?.message || '');
    const message = approvalOutcomeMessage(code, state.activeSession?.id) || responseErrorMessage(payload, err?.message || '');
    if (TRANSIENT_AUTH_RETRY_CODES.has(authCode)) return MOBILE_TRANSIENT_AUTH_ACTION_MESSAGE;
    // The three sentences moved VERBATIM into
    // public/js/send-refusal-copy.js so the phone and the desktop Conv composer cannot drift. The
    // guards stay here because the server may answer a decorated code; each one asks the table for the
    // canonical code it just proved, so the rendered text is byte-identical.
    if (/session_busy/.test(code)) return window.CTMSendRefusalCopy.line('session_busy');
    if (/session_input_in_flight/.test(code)) return window.CTMSendRefusalCopy.line('session_input_in_flight');
    if (/session_waiting_for_approval/.test(code)) return window.CTMSendRefusalCopy.line('session_waiting_for_approval');
    if (remoteErrorRequiresActivation(err)) return `This session is asleep on ${computerLabel(state.activeSession)}. Tap Activate (or send again) to wake it, then your message will deliver.`;
    // A refusal that named the scope it wanted needs no guess — the phone generates the remedy.
    const requiredScope = window.CTMMobileCommandOutcomePolicy.requiredScope(err);
    if (requiredScope) return phonePolicy.phoneScopeHint(requiredScope, state.auth?.tokenLabel || '');
    const sessionFailure = window.CTMMobileCommandOutcomePolicy.sessionFailureMessage(err, code);
    if (sessionFailure) return sessionFailure;
    if (/remote_action_not_enabled|approval.respond/.test(code)) return 'This action is not enabled from phone yet.';
    if (/unauthorized|device_token|required|mismatch|scope/.test(code) || /unauthorized|device_token|required|mismatch|scope/.test(authCode)) return 'This phone is not authorized for that action. Pair again or add the respond scope where this phone was paired.';
    // Never a bare generic failure — name the status when known, and always the next step.
    return message || code || `This reply didn't send and no reason came back${err?.status ? ` (HTTP ${err.status})` : ''}. Send it again, or open the session to check.`;
  }

  function captureDetailControlOrigin(card) {
    const view = detailWorkflowView;
    const lease = mobilePrivateLease;
    const sessionId = String(card?.id || '');
    if (!card || !view || !lease || view.lease !== lease || view.sessionId !== sessionId
      || String(state.activeSession?.id || '') !== sessionId || String(state.detail.sessionId || '') !== sessionId
      || !privateLeaseCurrent(lease)) return null;
    return { lease, view, sessionId, operation: {} };
  }

  function detailControlOriginCurrent(origin, owned = false) {
    if (!origin || detailWorkflowView !== origin.view || origin.view.lease !== origin.lease
      || mobilePrivateLease !== origin.lease || !privateLeaseCurrent(origin.lease)
      || String(state.activeSession?.id || '') !== origin.sessionId
      || String(state.detail.sessionId || '') !== origin.sessionId) return false;
    return !owned || origin.view.controlOperation === origin.operation;
  }

  async function sendApprovalResponse(decision = 'approve', { approvalId } = {}) {
    const card = state.activeSession;
    const origin = captureDetailControlOrigin(card);
    const clean = decision === 'deny' ? 'deny' : 'allow';
    if (!origin || state.controlSending) return;
    hideSendMenu();
    const requestId = String(approvalId || cardWait(card)?.approval?.requestId || '').trim();
    if (!requestId) { if (detailControlOriginCurrent(origin)) setControlStatus(deliveryCopy('approval_outcome', deliveryTarget(card?.id), { variant: 'terminal_only' }), ''); return; }
    const approvalRequestCurrent = () => {
      if (String(state.activeSession?.id || '') !== origin.sessionId) return false;
      if (String(cardWait(state.activeSession)?.approval?.requestId || '').trim() === requestId) return true;
      const sheetId = String(state.approvalSheet?.sessionId || '');
      if (sheetId !== origin.sessionId) return false;
      const sheetCard = findSession(sheetId) || state.activeSession;
      return String(cardWait(sheetCard)?.approval?.requestId || '').trim() === requestId;
    };

    const send = async () => {
      if (!detailControlOriginCurrent(origin) || state.controlSending
        || !approvalRequestCurrent()) return;
      origin.view.controlOperation = origin.operation;
      state.controlSending = true;
      let finalStatus = '';
      let finalKind = '';
      renderDetailAlert(card);
      renderApprovalRequestSheet();
      setControlStatus('Queuing approval...', '');
      try {
        const entry = await enqueueRemoteAction('approval.respond', { session_id: card.id, approval_id: requestId, decision: clean }, {
          actionKey: window.CTMMobileCommandOutcomePolicy.approvalActionKey(card.id, requestId, clean),
          text: clean === 'deny' ? 'Deny exact approval' : 'Approve exact approval',
        });
        if (detailControlOriginCurrent(origin, true) && approvalRequestCurrent()) {
          const queued = ['queued', 'sending', 'retrying'].includes(String(entry?.status || ''));
          finalStatus = queued ? (clean === 'deny' ? 'Denial queued on phone. Sending in background...' : 'Approval queued on phone. Sending in background...') : window.CTMMobileCommandOutcomePolicy.outboxReviewStatus(entry);
          finalKind = queued ? '' : 'error';
        }
      } catch (err) {
        if (detailControlOriginCurrent(origin, true) && approvalRequestCurrent()) {
          finalStatus = remoteSendErrorMessage(err);
          finalKind = 'error';
        }
      } finally {
        const ownsCurrentView = detailControlOriginCurrent(origin, true);
        if (origin.view.controlOperation === origin.operation) origin.view.controlOperation = null;
        if (ownsCurrentView) {
          state.controlSending = false;
          renderDetailAlert(state.activeSession);
          renderApprovalRequestSheet();
          if (finalStatus) setControlStatus(finalStatus, finalKind);
          updateComposerState();
        }
      }
    };

    await send();
  }

  async function sendEscapeToSession() {
    const card = state.activeSession;
    const origin = captureDetailControlOrigin(card);
    if (!origin || state.controlSending) return;
    const memdaCancel = isNativeMemdaSession(card);
    hideSendMenu();
    if (!detailControlOriginCurrent(origin) || state.controlSending) return;
    origin.view.controlOperation = origin.operation;
    state.controlSending = true;
    updateComposerState();
    setControlStatus(memdaCancel ? 'Queuing Memda stop...' : 'Queuing Esc...', '');
    try {
      await enqueueRemoteAction('session.cancel_stream', { session_id: card.id }, {
        actionKey: `${card.id}:cancel-stream`,
        text: memdaCancel ? 'Stop Memda session run' : 'Send Esc to terminal prompt',
      });
      if (detailControlOriginCurrent(origin, true)) setControlStatus(memdaCancel ? 'Stop queued on phone. Sending in background...' : 'Esc queued on phone. Sending in background...', '');
    } catch (err) {
      if (detailControlOriginCurrent(origin, true)) setControlStatus(remoteSendErrorMessage(err), 'error');
    } finally {
      const ownsCurrentView = detailControlOriginCurrent(origin, true);
      if (origin.view.controlOperation === origin.operation) origin.view.controlOperation = null;
      if (ownsCurrentView) { state.controlSending = false; updateComposerState(); }
    }
  }

  // Revive a deferred (post-restart) session in place on the Mac; optional pendingText is queued
  // server-side and delivered once live (auto-activate-on-send). Reviving an EXISTING session
  // takes only the id + carried text (cwd/cmd/args come from the stored row) — a reply-level act.
  async function activateDeferredSessionFlow(card, { pendingText = '', pendingMessageId = '' } = {}) {
    const lease = mobilePrivateLease;
    if (!privateLeaseCurrent(lease)) throw privateScopeChangedError();
    const target = detailActivateTarget(card);
    if (!target.canActivate) throw new Error('This session cannot be activated.');
    if (!phonePolicy.phoneCan(state.auth, 'activate')) {
      throw Object.assign(new Error(phonePolicy.phoneScopeHint('respond', state.auth?.tokenLabel || '')), { code: 'insufficient_scope' });
    }
    const body = { session_id: target.ctmSessionId };
    if (pendingText) {
      body.pending_text = pendingText;
      body.pending_message_id = pendingMessageId || remoteMessageId();
    }
    const response = await sendRemoteMessage('session.activate', body);
    if (!privateLeaseCurrent(lease)) throw privateScopeChangedError();
    const actionResult = response?.result?.result || response?.result || {};
    await refresh().catch(() => {});
    if (!privateLeaseCurrent(lease)) throw privateScopeChangedError();
    return { confirmed: true, result: actionResult, pendingMessageId: body.pending_message_id || '' };
  }

  async function wakeMobileSessionById(id) {
    const lease = mobilePrivateLease;
    const card = findSession(id);
    if (!card) throw new Error('Session not found.');
    if (!privateLeaseCurrent(lease)) return;
    await activateDeferredSessionFlow(card);
    if (!privateLeaseCurrent(lease)) return;
    toast('Wake requested.');
  }

  async function activateDetailSession() {
    const card = state.activeSession;
    const origin = captureDetailControlOrigin(card);
    const target = detailActivateTarget(card);
    if (!origin || !target.canActivate || state.controlSending) return;
    if (!phonePolicy.phoneCan(state.auth, 'activate')) {
      toast(phonePolicy.phoneScopeHint('respond', state.auth?.tokenLabel || ''));
      return;
    }
    hideMobileSkillPicker();
    hideSendMenu();
    if (!detailControlOriginCurrent(origin) || state.controlSending) return;
    origin.view.controlOperation = origin.operation;
    state.controlSending = true;
    renderDetailControls(card);
    const onComputer = computerLabel(card);
    setControlStatus(`Activating on ${onComputer}...`, '');
    let finalStatus = '';
    let finalKind = '';
    try {
      await activateDeferredSessionFlow(card);
      // No lifecycle claim from the reply; the card drives the UI. Clear only our in-flight line (a Ready line stays).
      if (state.controlStatus?.text === `Activating on ${onComputer}...`) setControlStatus('', '');
    } catch (err) {
      finalStatus = remoteSendErrorMessage(err);
      finalKind = 'error';
    } finally {
      const ownsCurrentView = detailControlOriginCurrent(origin, true);
      if (origin.view.controlOperation === origin.operation) origin.view.controlOperation = null;
      if (ownsCurrentView) {
        state.controlSending = false;
        renderDetailControls(state.activeSession);
        if (finalStatus) setControlStatus(finalStatus, finalKind);
        updateComposerState();
      }
    }
  }

  async function resumeDetailSession() {
    const card = state.activeSession;
    const origin = captureDetailControlOrigin(card);
    const target = detailResumeTarget(card);
    if (!origin || !target.canResume || state.controlSending) return;
    if (!phonePolicy.phoneCan(state.auth, 'resume')) {
      toast(phonePolicy.phoneScopeHint('create', state.auth?.tokenLabel || ''));
      return;
    }
    hideMobileSkillPicker();
    hideSendMenu();
    await (async () => {
      if (!detailControlOriginCurrent(origin) || state.controlSending) return;
        origin.view.controlOperation = origin.operation;
        let finalStatus = '';
        let finalKind = '';
        state.controlSending = true;
        renderDetailControls(card);
        setControlStatus('Starting resume...', '');
        try {
          const response = await api('/api/sessions/resume', {
            method: 'POST',
            body: {
              session_id: target.ctmSessionId || target.sessionId,
              agent_session_id: target.agentSessionId || undefined,
              provider_resume_id: target.providerResumeId || undefined,
              agent: target.agent || undefined,
              cwd: target.cwd || undefined,
              title: target.title || undefined,
            },
          });
          if (!detailControlOriginCurrent(origin, true)) return;
          const resumedId = String(response?.tab_id || response?.id || '').trim();
          if (resumedId) {
            const resumedCard = {
              ...card,
              id: resumedId,
              sessionId: resumedId,
              title: response.title || target.title || card.title,
              agent: response.agent || target.agent || card.agent,
              provider: response.provider || card.provider,
              cwd: response.cwd || target.cwd || card.cwd,
              project: response.cwd || target.cwd || card.project,
              status: 'running',
              actionLabel: 'Open',
              goal: 'Session resume has started on your computer.',
              evidence: ['resumed'],
              lastActivity: new Date().toISOString(),
            };
            finalStatus = 'Resume started.';
            finalKind = 'ok';
            await refresh().catch(() => {});
            if (!detailControlOriginCurrent(origin, true)) return;
            state.sessions = [resumedCard, ...state.sessions.filter((item) => item.id !== resumedId)];
            openDetail(resumedId);
            return;
          }
          finalStatus = 'Resume started.';
          finalKind = 'ok';
          await refresh().catch(() => {});
          if (!detailControlOriginCurrent(origin, true)) return;
        } catch (err) {
          if (detailControlOriginCurrent(origin, true)) {
            finalStatus = remoteSendErrorMessage(err);
            finalKind = 'error';
          }
          throw err;
        } finally {
          const ownsCurrentView = detailControlOriginCurrent(origin, true);
          if (origin.view.controlOperation === origin.operation) origin.view.controlOperation = null;
          if (ownsCurrentView) {
            state.controlSending = false;
            renderDetailControls(state.activeSession);
            if (finalStatus) setControlStatus(finalStatus, finalKind);
            updateComposerState();
          }
        }
    })();
  }

  async function submitDetailReplyViaActivation(card, outboundText, input, snapshot, origin) {
    if (!detailWorkflowOriginCurrent(origin)) return;
    if (!phonePolicy.phoneCan(state.auth, 'activate')) {
      setComposerStatus(phonePolicy.phoneScopeHint('respond', state.auth?.tokenLabel || ''), 'error', input);
      updateComposerState(input);
      return;
    }
    setComposerStatus(`Activating the session on ${computerLabel(card)} first…`, '', input);
    updateComposerState(input);
    const pendingMessageId = remoteMessageId();
    try {
      if (!detailWorkflowOriginCurrent(origin)) return;
      const outcome = await activateDeferredSessionFlow(card, {
        pendingText: outboundText,
        pendingMessageId,
      });
      if (!detailWorkflowOriginCurrent(origin)) return;
      // The server has queued this message and is reviving the session.
      // Show it optimistically and clear the composer.
      appendStreamEvent({
        role: 'user',
        text: outboundText,
        timestamp: new Date().toISOString(),
        uuid: `phone-activate-${pendingMessageId}`,
      });
      const status = String(outcome?.result?.status || '');
      if (!detailWorkflowOriginCurrent(origin)) return;
      setComposerStatus(
        status === 'already_live'
          ? deliveryCopy('sent', deliveryTarget(card?.id))
          : 'Activating session… your message will send once it is live.',
        'ok',
        input,
      );
      updateComposerState(input);
      if (!detailWorkflowOriginCurrent(origin)) return;
      // Only after the full captured workflow origin still matches may the generic exact-card
      // composer predicate follow refresh's same-view card hydration.
      const currentSnapshot = { ...snapshot, card: state.activeSession };
      if (!composerSnapshotStillCurrent(currentSnapshot.card, input, origin.rawDraft, origin.attachments)) return;
      clearSubmittedDetailComposer(input, currentSnapshot);
    } catch (err) {
      if (!detailWorkflowOriginCurrent(origin)) return;
      setComposerStatus(remoteSendErrorMessage(err), 'error', input);
      updateComposerState(input);
    }
  }

  function workflowRoutingAgent(card) {
    if (!card || isNativeMemdaSession(card)) return '';
    const values = [card.agent, card.agentType, card.agent_type, card.type];
    return values.map((value) => String(value || '').trim().toLowerCase())
      .find((value) => ['codex', 'claude', 'opencode'].includes(value)) || '';
  }

  function detailWorkflowAgentIdentity(card) {
    if (!card || card._placeholder) return '';
    const routingAgent = workflowRoutingAgent(card);
    if (routingAgent) return routingAgent;
    if (isNativeMemdaSession(card)) return 'native-memda';
    return [card.agent, card.agentType, card.agent_type, card.type]
      .map((value) => String(value || '').trim().toLowerCase())
      .find((value) => value && value !== 'agent' && value !== 'session') || '';
  }

  function closeWorkflowRouteSheet(choice = 'cancel', expectedPending = state.workflowRoute.pending) {
    if (!expectedPending || state.workflowRoute.pending !== expectedPending) return false;
    state.workflowRoute.pending = null;
    if (expectedPending.focusTimer) clearTimeout(expectedPending.focusTimer);
    expectedPending.focusTimer = null;
    const sheet = $('workflow-route-sheet');
    if (sheet) sheet.hidden = true;
    for (const id of ['workflow-route-title', 'workflow-route-copy']) {
      const label = $(id);
      if (label) label.textContent = '';
    }
    if (!expectedPending.settled) {
      expectedPending.settled = true;
      expectedPending.resolve(choice);
    }
    return true;
  }

  function retireDetailWorkflowView(expectedView = detailWorkflowView) {
    if (!expectedView || detailWorkflowView !== expectedView) return false;
    const hadControlOperation = !!expectedView.controlOperation;
    expectedView.controlOperation = null;
    if (hadControlOperation) {
      state.controlSending = false;
      updateComposerState();
    }
    detailWorkflowView = null;
    const pending = state.workflowRoute.pending;
    if (pending?.view === expectedView) closeWorkflowRouteSheet('cancel', pending);
    return true;
  }

  function chooseWorkflowRoute(match, origin) {
    const prior = state.workflowRoute.pending;
    if (prior) closeWorkflowRouteSheet('cancel', prior);
    let resolveChoice;
    const promise = new Promise((resolve) => { resolveChoice = resolve; });
    const pending = { resolve: resolveChoice, settled: false, focusTimer: null, view: origin.view, origin };
    state.workflowRoute.pending = pending;
    $('workflow-route-title').textContent = `Run ${match.workflowName}?`;
    $('workflow-route-copy').textContent = `This prompt matched at ${Math.round(match.confidence * 100)}% confidence.`;
    $('workflow-route-sheet').hidden = false;
    pending.focusTimer = setTimeout(() => {
      pending.focusTimer = null;
      if (state.workflowRoute.pending !== pending || !detailWorkflowOriginCurrent(origin)) return;
      $('workflow-route-confirm')?.focus();
    }, 0);
    return { promise, pending };
  }

  function composerSnapshotStillCurrent(card, input, rawDraft, attachments) {
    return state.activeSession === card && $('detail-input') === input && getComposerText(input) === rawDraft && state.composerAttachments.length === attachments.length && attachments.every((item, index) => state.composerAttachments[index] === item);
  }

  function clearSubmittedDetailComposer(input, snapshot) {
    if (snapshot && !composerSnapshotStillCurrent(snapshot.card, input, snapshot.rawDraft, snapshot.attachments)) return false;
    setComposerText('', { input, focus: false, cursor: false });
    state.promptHistory.index = -1;
    state.promptHistory.draft = '';
    updatePromptHistoryStrip({ hide: true });
    autoSizeComposer(input); clearComposerAttachments(); updateComposerState(input);
    return true;
  }

  function captureDetailWorkflowOrigin(card, input, snapshot, prompt) {
    const view = detailWorkflowView;
    const lease = mobilePrivateLease;
    const agent = detailWorkflowAgentIdentity(card);
    if (!view || !lease || view.lease !== lease || view.sessionId !== String(card?.id || '')
      || (view.agent && view.agent !== agent) || !privateLeaseCurrent(lease)) return null;
    if (!view.agent && agent) view.agent = agent;
    return {
      view, lease, sessionId: view.sessionId, agent: view.agent, input,
      rawDraft: String(snapshot?.rawDraft ?? ''),
      attachments: Array.isArray(snapshot?.attachments) ? snapshot.attachments.slice() : [],
      prompt: String(prompt || ''),
    };
  }

  function detailWorkflowOriginCurrent(origin) {
    if (!origin || detailWorkflowView !== origin.view || origin.view.lease !== origin.lease
      || mobilePrivateLease !== origin.lease || !privateLeaseCurrent(origin.lease)) return false;
    const active = state.activeSession;
    if (String(active?.id || '') !== origin.sessionId) return false;
    const agent = detailWorkflowAgentIdentity(active);
    if (origin.view.agent && origin.view.agent !== agent) return false;
    if (!origin.view.agent && agent) origin.view.agent = agent;
    if (!origin.agent && agent) origin.agent = agent;
    return agent === origin.agent && origin.view.agent === agent
      && $('detail-input') === origin.input && getComposerText(origin.input) === origin.rawDraft
      && state.composerAttachments.length === origin.attachments.length
      && origin.attachments.every((item, index) => state.composerAttachments[index] === item);
  }

  async function maybeRouteDetailWorkflow(card, prompt, input, snapshot, origin) {
    if (window.CTM_ENABLE_CODING_AGENT_WORKFLOW_ROUTING !== true) return false;
    if (!workflowRoutingAgent(card) || !String(prompt || '').trim()) return false;
    if (!detailWorkflowOriginCurrent(origin)) return true;
    setComposerStatus('Checking workflows...', '', input);
    updateComposerState(input);
    let match;
    try {
      match = await api(`/api/sessions/${encodeURIComponent(origin.sessionId)}/workflow-match`, {
        method: 'POST', body: { prompt: origin.prompt }, timeoutMs: 10000,
      });
    } catch (err) {
      if (!detailWorkflowOriginCurrent(origin) || err?.code === 'private_scope_changed') return true;
      setComposerStatus('Workflow matching is unavailable; sending normally.', '', input);
      updateComposerState(input);
      return false;
    }
    if (!detailWorkflowOriginCurrent(origin)) return true;
    if (!match?.matched || match.action === 'none') return false;
    const action = String(match.action || '');
    const workflow = {
      action,
      workflowId: String(match.workflowId || ''),
      decisionId: String(match.decisionId || ''),
      workflowName: String(match.workflowName || ''),
      confidence: Number.isFinite(Number(match.confidence)) ? Number(match.confidence) : 0,
    };
    let routePrompt = null;
    try {
      if (workflow.action === 'suggest') {
        routePrompt = chooseWorkflowRoute(workflow, origin);
        const choice = await routePrompt.promise;
        if (!detailWorkflowOriginCurrent(origin)) return true;
        if (choice === 'cancel') {
          setComposerStatus('Kept in composer.', '', input);
          updateComposerState(input);
          return true;
        }
        if (choice === 'normal') {
          try {
            await api(`/api/sessions/${encodeURIComponent(origin.sessionId)}/workflow-outcome`, {
              method: 'POST',
              body: { prompt: origin.prompt, workflowId: workflow.workflowId, decisionId: workflow.decisionId, outcome: 'dismissed' },
              timeoutMs: 10000,
            });
          } catch (err) {
            if (!detailWorkflowOriginCurrent(origin) || err?.code === 'private_scope_changed') return true;
            setComposerStatus('Sending normally; workflow feedback could not be recorded.', 'error', input);
          }
          return detailWorkflowOriginCurrent(origin) ? false : true;
        }
      }

      if (!detailWorkflowOriginCurrent(origin)) return true;
      try {
        await api(`/api/sessions/${encodeURIComponent(origin.sessionId)}/workflow-route`, {
          method: 'POST',
          body: {
            prompt: origin.prompt,
            workflowId: workflow.workflowId,
            decisionId: workflow.decisionId,
            confirmed: workflow.action === 'suggest',
          },
          timeoutMs: 10000,
        });
        if (!detailWorkflowOriginCurrent(origin)) return true;
        // The workflow origin proves the same genuine view, lease, session ID and agent. Refresh
        // only the card reference passed to the ordinary snapshot guard so a same-session card
        // replacement cannot discard a still-current workflow result.
        clearSubmittedDetailComposer(input, { ...snapshot, card: state.activeSession });
        setComposerStatus('Workflow queued.', 'ok', input);
      } catch (err) {
        if (!detailWorkflowOriginCurrent(origin) || err?.code === 'private_scope_changed') return true;
        setComposerStatus(err?.message || 'Workflow routing failed.', 'error', input);
        updateComposerState(input);
      }
      return true;
    } finally {
      if (routePrompt) closeWorkflowRouteSheet('cancel', routePrompt.pending);
    }
  }

  async function submitDetailReply(event) {
    event.preventDefault();
    hideMobileSkillPicker();
    hideSendMenu();
    const input = $('detail-input');
    const rawDraft = getComposerText(input);
    const text = rawDraft.trim();
    const attachments = state.composerAttachments.slice();
    const card = state.activeSession;
    const snapshot = { card, rawDraft, attachments };
    if (!card) return;
    const origin = captureDetailWorkflowOrigin(card, input, snapshot, text);
    if (attachments.some((item) => item.status !== 'ready')) {
      setAttachmentComposerStatus('Wait for uploads to finish, or retry/remove failed attachments.', 'error', input);
      return;
    }
    if (!text && !attachments.length) {
      showSendMenu({ suppressNextClick: false, focus: false });
      return;
    }
    const outboundText = buildComposerTransportText(text, attachments);
    // Auto-activate-on-send: a deferred (post-restart) session has no live terminal yet.
    // Rather than queue a normal send that would be rejected and retried forever, run the
    // activate flow first; the server revives the session and queues this message to
    // deliver once it is live.
    if (isDeferredRestoreSession(card)) {
      await submitDetailReplyViaActivation(card, outboundText, input, snapshot, origin);
      return;
    }
    if (!attachments.length && state.detail.freeTextAnswer) {
      const pendingAnswer = state.detail.freeTextAnswer;
      if (!detailWorkflowOriginCurrent(origin)) return;
      try {
        const answer = await sendFreeTextChoiceAnswer(card, text, pendingAnswer);
        if (!detailWorkflowOriginCurrent(origin)) return;
        if (answer?.handled) {
          if (answer.consumed && state.detail.freeTextAnswer === pendingAnswer) { state.detail.freeTextAnswer = null; syncFreeTextAnswerHint(); clearSubmittedDetailComposer(input, snapshot); }
          return;
        }
      } catch (err) {
        if (!detailWorkflowOriginCurrent(origin)) return;
        if (state.detail.freeTextAnswer === pendingAnswer) markTerminalChoiceActionFailed(pendingAnswer.actionKey, '');
        setComposerStatus(remoteSendErrorMessage(err), 'error', input);
        updateComposerState(input);
        return;
      }
    }
    if (!origin || !detailWorkflowOriginCurrent(origin)) return;
    if (!attachments.length && await maybeRouteDetailWorkflow(card, text, input, snapshot, origin)) return;
    if (!detailWorkflowOriginCurrent(origin)) return;
    try {
      const entry = await enqueueDetailReply(card, outboundText, attachments, rawDraft);
      if (!detailWorkflowOriginCurrent(origin)) return;
      appendQueuedUserMessage(entry);
      clearSubmittedDetailComposer(input, snapshot);
      window.CTMPromptCardTriggers?.noteSlashSend?.(card.id, text); // A successful phone send whose first non-space char is a slash arms the one-open window; every other send is ignored by the trigger prefix test.
    } catch (err) {
      if (!detailWorkflowOriginCurrent(origin)) return;
      const refusalCode = responseErrorCode(err?.payload || {}, err?.code || err?.message || '');
      setComposerStatus(remoteSendErrorMessage(err), 'error', input, { action: window.CTMPromptCardTriggers?.composerActionFor?.(refusalCode, card.id) || null }); // The waiting-for-approval copy carries an Open terminal action (null for every other refusal).
      updateComposerState(input);
    }
  }

  async function enqueueDetailReply(card, outboundText, attachments = [], draftText = '') {
    const messageType = isNativeMemdaSession(card) ? 'memda.send_message' : 'session.send_message';
    const body = { session_id: card.id, text: outboundText };
    if (messageType === 'memda.send_message') {
      if (attachments.length) body.attachments = CtmPhoneComposerImages.orderChips(draftText, attachments);
      appendMemdaModelSelection(body, card);
    }
    return enqueueRemoteReply(messageType, body);
  }

  // One card, three visible outcomes: sending -> sent (waiting for the Mac) -> the
  // next tail replaces the card; or failed with the options enabled again. Nothing here is a
  // timed latch: a sent card stays disabled until a tail proves the Mac advanced, or until the
  // 5 s watchdog re-requests the tail and re-enables the options.
  function emptyChoiceAction() {
    return { inFlightKey: '', sentKey: '', sentValue: '', stillWaitingKey: '', failedKey: '', failedReason: '' };
  }

  function clearChoiceStillWaitingTimer() {
    if (choiceStillWaitingTimer !== null && choiceStillWaitingTimer !== undefined) clearTimeout(choiceStillWaitingTimer);
    choiceStillWaitingTimer = null;
  }

  function currentRenderedTerminalChoice() {
    const resumeRow = renderActiveResumePromptRow();
    if (resumeRow) {
      const resume = state.activeSession?.resume;
      const prompt = resume?.prompt;
      const identity = String(prompt?.promptKey || prompt?.fingerprint || '');
      if (Number(resume?.schemaVersion) !== 2 || resume?.phase !== 'awaiting_user' || !prompt
        || prompt.stale === true || (identity && state.resumePromptRejectedIdentity === identity)
        || !prompt.canSelectStructurally || !Array.isArray(prompt.options) || !prompt.options.length) return null;
      const choice = { sessionId: String(state.activeSession?.id || ''), fingerprint: String(prompt.fingerprint || ''), generation: Math.max(0, Number(resume.generation || 0)) };
      return { ...choice, actionKey: window.CTMPromptCard.choiceActionKey(choice, state.activeSession?.id), kind: 'resume', choice: prompt };
    }
    const choice = state.detail.liveTail?.choice;
    if (!choice) return null;
    const selected = { sessionId: String(state.activeSession?.id || ''), fingerprint: String(choice.fingerprint || ''), generation: Math.max(0, Number(choice.generation || 0)) };
    return { ...selected, actionKey: window.CTMPromptCard.choiceActionKey(selected, state.activeSession?.id), kind: 'live', choice };
  }

  const privateTerminalChoiceActions = window.CTMMobilePrivateTerminalChoiceActions.createPrivateTerminalChoiceActions({
    getCurrentChoice: currentRenderedTerminalChoice,
    captureOrigin: (choice) => captureDetailControlOrigin(state.activeSession?.id === choice.sessionId ? state.activeSession : null),
    originCurrent: (origin) => detailControlOriginCurrent(origin),
    markStarted: markTerminalChoiceActionStarted,
    getChoiceOperation: () => state.detail.choiceAction,
    getPendingAnswer: () => state.detail.freeTextAnswer,
    enqueueRemoteAction,
    onQueued: (entry) => {
      setComposerStatus(remoteOutboxQueuedStatus(entry), '');
      updateComposerState();
    },
    onError: (error, choice) => {
      markTerminalChoiceActionFailed(choice.actionKey, remoteOutboxErrorCode(error));
      setComposerStatus(remoteSendErrorMessage(error), 'error');
    },
    onFinally: () => updateComposerState(),
  });

  function resubscribeTerminalTail() {
    const sessionId = state.activeStreamSessionId || state.activeSession?.id;
    if (!sessionId || !isWsOpen(state.ws)) return false;
    try {
      state.ws.send(JSON.stringify({ type: 'subscribe-terminal-tail', sessionId, ...((window.CTMPromptCard?.wantsScreen?.(sessionId) || window.CTMPromptCardTriggers?.wantsScreen?.(sessionId)) ? { screen: true } : {}) })); // Same opt-in on the resubscribe path.
      return true;
    } catch (error) {
      window.ClientErrors.report('mobile-terminal-tail-resubscribe', error, { sessionId });
      return false;
    }
  }

  function markTerminalChoiceActionStarted(actionKey) {
    const key = String(actionKey || '').trim();
    if (!key) return false;
    const current = state.detail.choiceAction || emptyChoiceAction();
    const sentAndWaiting = current.sentKey === key && current.stillWaitingKey !== key;
    if (current.inFlightKey === key || sentAndWaiting) return false;
    clearChoiceStillWaitingTimer();
    state.detail.choiceAction = { ...emptyChoiceAction(), inFlightKey: key };
    renderUnifiedTimeline();
    return true;
  }

  // The server accepted the tap. A checkbox toggle only edits the form, so it just frees the card.
  function markTerminalChoiceActionSent(actionKey, value = '', toggle = false) {
    const key = String(actionKey || '').trim();
    const current = state.detail.choiceAction || emptyChoiceAction();
    if (key && current.inFlightKey && current.inFlightKey !== key) return;
    if (toggle || !key) {
      state.detail.choiceAction = emptyChoiceAction();
      renderUnifiedTimeline();
      return;
    }
    state.detail.choiceAction = { ...emptyChoiceAction(), sentKey: key, sentValue: String(value || '') };
    armChoiceStillWaitingTimer(key, Number(state.detail.liveTail?.seq || 0));
    renderUnifiedTimeline();
  }

  function markTerminalChoiceActionFailed(actionKey, code = '') {
    const key = String(actionKey || '').trim();
    const current = state.detail.choiceAction || emptyChoiceAction();
    if (key && current.inFlightKey && current.inFlightKey !== key) return;
    clearChoiceStillWaitingTimer();
    state.detail.choiceAction = {
      ...emptyChoiceAction(),
      failedKey: key,
      // The helper line a failed choice action shows: the once-only "that menu changed" case
      // versus a plain retry. Phone UI copy — it is keyed by CTM's own outcome codes, never by
      // provider text (rehomed from the deleted choice-card renderer).
      failedReason: code === 'choice_stale' || code === 'choice_prompt_not_found'
        ? 'That menu changed in the session. Showing the current one.'
        : 'Could not confirm the selection. Try again.',
    };
    renderUnifiedTimeline();
  }

  function armChoiceStillWaitingTimer(key, seqAtSend) {
    clearChoiceStillWaitingTimer();
    choiceStillWaitingSeq = seqAtSend;
    const sessionId = state.activeSession?.id || '';
    const origin = captureDetailControlOrigin(state.activeSession);
    const choice = currentRenderedTerminalChoice();
    const operation = state.detail.choiceAction;
    if (!origin || !choice || choice.actionKey !== key) return;
    let handle = null;
    handle = setTimeout(() => {
      if (choiceStillWaitingTimer !== handle) return;
      const current = state.detail.choiceAction || {};
      const rendered = currentRenderedTerminalChoice();
      if (current !== operation || !detailControlOriginCurrent(origin) || current.sentKey !== key
        || (state.activeSession?.id || '') !== sessionId || rendered?.actionKey !== key
        || rendered.fingerprint !== choice.fingerprint || rendered.generation !== choice.generation) return;
      // Only a quiet 5 s frees the card: a tail with a different seq re-arms this timer (reconcile below), so
      // reaching here means no tail arrived since the tap. Ask the server for the current one.
      if (Number(state.detail.liveTail?.seq || 0) !== seqAtSend) return;
      choiceStillWaitingTimer = null;
      resubscribeTerminalTail();
      state.detail.choiceAction = { ...current, stillWaitingKey: key };
      renderUnifiedTimeline();
    }, CHOICE_STILL_WAITING_MS);
    choiceStillWaitingTimer = handle;
  }

  // A tail arrived. If its question is not the one the phone acted on, the Mac advanced: drop the
  // sent/failed marks (and any pending free-text answer) that belonged to the old question.
  function reconcileChoiceStateWithTail(tail) {
    const choice = tail?.choice || null;
    // A tail is the server truth: every optimistic checkbox flip is either confirmed by it or
    // superseded, so the pending markers are dropped here.
    window.CTMPromptCard?.clearToggleMarkers?.();
    // The form's local state is keyed by requestId — a tail that still carries the
    // SAME form keeps it, and a tail with no form (or a new one) discards it.
    const form = choice?.form && typeof choice.form === 'object' ? choice.form : null;
    window.CTMPromptCard?.syncInlineForm?.(form ? form.questions : [], form ? form.requestId : '');
    const currentKey = choice ? window.CTMPromptCard.choiceActionKey(choice, state.activeSession?.id) : '';
    const action = state.detail.choiceAction || emptyChoiceAction();
    const tracked = action.sentKey || action.failedKey;
    if (tracked && tracked !== currentKey) {
      clearChoiceStillWaitingTimer();
      state.detail.choiceAction = emptyChoiceAction();
    }
    // The same question is still up and the Mac is alive (a tail with a new seq): restart the quiet period.
    if (action.sentKey && action.sentKey === currentKey && action.stillWaitingKey !== currentKey
      && choiceStillWaitingTimer && Number(tail?.seq || 0) !== Number(choiceStillWaitingSeq)) {
      armChoiceStillWaitingTimer(currentKey, Number(tail?.seq || 0));
    }
    const pending = state.detail.freeTextAnswer;
    if (pending && (!choice || choice.fingerprint !== pending.fingerprint)) {
      state.detail.freeTextAnswer = null;
      syncFreeTextAnswerHint();
    }
  }

  // Free-text option: the answer is typed in the normal composer, then sent with the selection.
  function syncFreeTextAnswerHint() {
    const pending = state.detail.freeTextAnswer;
    const input = $('detail-input');
    const status = $('composer-status');
    let hint = $('detail-choice-answer-hint');
    if (input) {
      if (pending) {
        if (input.dataset.defaultPlaceholder == null) input.dataset.defaultPlaceholder = input.getAttribute('data-placeholder') || '';
        input.setAttribute('data-placeholder', `Your answer to: ${pending.title}`);
      } else if (input.dataset.defaultPlaceholder != null) {
        input.setAttribute('data-placeholder', input.dataset.defaultPlaceholder);
        delete input.dataset.defaultPlaceholder;
      }
    }
    if (!pending) {
      if (hint) hint.remove();
      return;
    }
    if (!hint && status?.parentNode) {
      hint = document.createElement('div');
      hint.id = 'detail-choice-answer-hint';
      hint.className = 'composer-choice-hint';
      status.parentNode.insertBefore(hint, status);
    }
    if (hint) {
      hint.innerHTML = `<span class="composer-choice-hint-text"></span><button type="button" class="composer-choice-hint-cancel" data-choice-answer-cancel="true">Cancel</button>`;
      hint.querySelector('.composer-choice-hint-text').textContent = `Your answer to: ${pending.title}`;
      hint.querySelector('[data-choice-answer-cancel]').addEventListener('click', cancelFreeTextChoiceAnswer);
    }
  }

  function beginFreeTextChoiceAnswer(value, label, fingerprint, actionKey, generation) {
    const current = currentRenderedTerminalChoice();
    const choice = current?.choice;
    if (!choice || current.fingerprint !== fingerprint || (generation !== undefined && Number(generation) !== current.generation)
      || (actionKey && String(actionKey) !== current.actionKey)) return;
    const origin = captureDetailControlOrigin(state.activeSession);
    if (!origin) return;
    state.detail.freeTextAnswer = {
      actionKey: current.actionKey,
      sessionId: current.sessionId,
      value: String(value),
      label: String(label || ''),
      fingerprint,
      generation: current.generation,
      origin,
      title: String(choice.title || label || 'this question'),
    };
    syncFreeTextAnswerHint();
    const input = $('detail-input');
    if (input) input.focus();
  }

  function cancelFreeTextChoiceAnswer() {
    state.detail.freeTextAnswer = null;
    syncFreeTextAnswerHint();
  }

  // Handles a latched free-text answer without letting busy or stale latches become normal replies.
  async function sendFreeTextChoiceAnswer(card, text, pending = state.detail.freeTextAnswer) {
    if (!pending) return null;
    if (String(card?.id || '') !== String(pending.sessionId || '')) return { handled: true, queued: false, consumed: false };
    return privateTerminalChoiceActions.sendFreeText({ pending, text });
  }

  function markLiveTerminalSubmitActionStarted(actionKey) {
    const key = String(actionKey || '').trim();
    if (!key) return false;
    const current = state.detail.submitInputAction || {};
    const completedFresh = current.completedKey === key && Date.now() - Number(current.completedAt || 0) < 15000;
    if (current.inFlightKey === key || completedFresh) return false;
    state.detail.submitInputAction = {
      ...current,
      inFlightKey: key,
      inFlightAt: Date.now(),
    };
    renderUnifiedTimeline();
    return true;
  }

  function markLiveTerminalSubmitActionDone(actionKey, completed = false) {
    const key = String(actionKey || '').trim();
    const current = state.detail.submitInputAction || {};
    if (key && current.inFlightKey && current.inFlightKey !== key) return;
    state.detail.submitInputAction = {
      ...current,
      inFlightKey: '',
      ...(completed && key ? { completedKey: key, completedAt: Date.now() } : {}),
    };
    renderUnifiedTimeline();
  }

  async function submitLiveTerminalInput(actionKey = '') {
    hideMobileSkillPicker();
    hideSendMenu();
    const card = state.activeSession;
    const key = String(actionKey || '').trim();
    if (!card || !key) return;
    // The phone sent owner input to a session on
    // a remote box, so that box's wait re-anchors here (the desktop twin is runtime-13.js
    // `_sendTerminalInputThroughResumeGate`; the pair with the `terminal-tail` noteHeard above).
    globalThis.CTMRelayLinkStatus?.noteTyped?.(phoneMachineFacts(card).machine);
    const queued = activeOutboxEntryByActionKey(key);
    if (queued) {
      setComposerStatus(remoteOutboxQueuedStatus(queued), ''); state.composerClaim = { sessionId: queued.sessionId, entryId: queued.id }; // The deduped row claims the composer
      scheduleRemoteOutboxDrain(0);
      return;
    }
    if (!markLiveTerminalSubmitActionStarted(key)) {
      setComposerStatus(deliveryCopy('waiting_machine', deliveryTarget(card.id), { variant: 'already_submitted' }), '');
      scheduleDetailMessageRefresh('submit-input-dedupe', 250);
      return;
    }
    setComposerStatus('Queuing current terminal input...', '');
    updateComposerState();
    try {
      const entry = await enqueueRemoteAction('session.submit_input', {
        session_id: card.id,
      }, {
        actionKey: key,
        text: 'Submit current terminal input',
      });
      if (state.activeSession === card) {
        setComposerStatus(remoteOutboxQueuedStatus(entry), '');
        renderUnifiedTimeline();
      }
    } catch (err) {
      if (state.activeSession === card) {
        markLiveTerminalSubmitActionDone(key, false);
        setComposerStatus(remoteSendErrorMessage(err), 'error');
      }
    } finally {
      updateComposerState();
    }
  }

  function handleTerminalChoiceNoLongerActive(actionKey) {
    const current = currentRenderedTerminalChoice();
    if (!current || String(actionKey || '') !== current.actionKey) return;
    // The server just told us this exact prompt instance can no longer be answered
    // (choice_stale / choice_prompt_not_found — both terminal). Record its identity BEFORE the
    // refresh() below re-reads a still-latched phase — otherwise renderActiveResumePromptRow would
    // rebuild the identical, now-dead option buttons every time.
    if (current.kind === 'resume') {
      const prompt = state.activeSession?.resume?.prompt;
      const identity = String((prompt && (prompt.promptKey || prompt.fingerprint)) || '');
      if (identity) state.resumePromptRejectedIdentity = identity;
    }
    markTerminalChoiceActionFailed(actionKey, 'choice_stale');
    resubscribeTerminalTail();
    scheduleDetailMessageRefresh('choice-stale', 200);
    refresh().catch(() => {});
  }

  function handleResumePromptEscape(identity) {
    // Explicit user action only. This must NOT send any keystroke, option selection, or
    // navigation to the PTY, and must NOT call submitTerminalChoice/enqueueRemoteAction — it only
    // stops rendering the (believed-dead) prompt row client-side so the live terminal content
    // underneath is visible again. Mirrors the desktop escape button's contract exactly.
    if (identity) state.resumePromptEscapedIdentity = identity;
    renderUnifiedTimeline();
  }

  async function submitTerminalChoice(value, label, fingerprint = '', actionKey = '', generation) {
    hideMobileSkillPicker();
    hideSendMenu();
    return privateTerminalChoiceActions.submitChoice({ value, label, fingerprint, actionKey,
      ...(generation !== undefined ? { generation } : {}) });
  }

  async function submitTerminalChoiceForm(fingerprint = '', actionKey = '', generation) {
    hideMobileSkillPicker();
    hideSendMenu();
    return privateTerminalChoiceActions.submitForm({ fingerprint, actionKey,
      ...(generation !== undefined ? { generation } : {}), submit: true });
  }

  // Passkey ENROLMENT is sign-in setup, NOT an owner action. The passkey step-up is retired from
  // owner actions only (grants, approvals, owner asks, cards, admin actions), so
  // adding a passkey for this CTM URL still asks for a FRESH step-up first — exactly as at HEAD. The one
  // caller is registerPasskeyForOrigin(), so no owner action can reach a passkey ceremony. A phone whose
  // step-up is already fresh skips a repeat ceremony — the same fact the server checks
  // (lib/mobile-auth-api.js requirePasskeyEnrollmentAuth). HEAD confirmed this in the #stepup-sheet
  // dialog; the OS passkey prompt is the confirmation now, so `title`/`copy`/`label` are carried only to
  // keep the call site identical to HEAD.
  async function withStepUp(config) {
    if (state.auth?.stepUpFresh !== true) await performStepUp();
    return config.action();
  }

  async function performStepUp() {
    const lease = mobilePrivateLease;
    if (!mobilePrivateReady || !privateLeaseCurrent(lease)) throw privateScopeChangedError();
    assertPhoneFeatureAvailable('Passkey step-up');
    if (!window.PublicKeyCredential || !navigator.credentials) {
      throw Object.assign(new Error('This browser cannot use passkeys for CTM step-up.'), { name: 'NotSupportedError' });
    }
    if (!privateLeaseCurrent(lease)) throw privateScopeChangedError();
    const begin = await api('/api/auth/begin-step-up', { method: 'POST', body: {} });
    if (!privateLeaseCurrent(lease)) throw privateScopeChangedError();
    const controller = new AbortController();
    privateRequestControllers.add(controller);
    let credential;
    try {
      credential = await navigator.credentials.get({
        publicKey: requestOptionsFromJSON(begin.options), signal: controller.signal,
      });
    } finally { privateRequestControllers.delete(controller); }
    if (!privateLeaseCurrent(lease)) throw privateScopeChangedError();
    await api('/api/auth/finish-step-up', {
      method: 'POST',
      body: {
        response: credentialToJSON(credential),
      },
    });
    if (!privateLeaseCurrent(lease)) throw privateScopeChangedError();
    const fresh = await api('/api/auth/me');
    if (!privateLeaseCurrent(lease) || !mobilePrivateStateRuntime.matchesAuth(fresh?.auth, lease)) throw privateScopeChangedError();
    if (!privateLeaseCurrent(lease)) throw privateScopeChangedError();
    state.auth = fresh.auth || { ...(state.auth || {}), stepUpFresh: true };
  }

  function requestOptionsFromJSON(options) {
    const out = { ...options };
    out.challenge = b64urlToBuffer(options.challenge);
    out.allowCredentials = (options.allowCredentials || []).map((cred) => ({
      ...cred,
      id: b64urlToBuffer(cred.id),
    }));
    return out;
  }

  function creationOptionsFromJSON(options) {
    const out = { ...options };
    out.challenge = b64urlToBuffer(options.challenge);
    if (out.user?.id) out.user = { ...out.user, id: b64urlToBuffer(out.user.id) };
    out.excludeCredentials = (options.excludeCredentials || []).map((cred) => ({
      ...cred,
      id: b64urlToBuffer(cred.id),
    }));
    return out;
  }

  function b64urlToBuffer(value) {
    const pad = '='.repeat((4 - String(value).length % 4) % 4);
    const base64 = String(value).replace(/-/g, '+').replace(/_/g, '/') + pad;
    const raw = atob(base64);
    const bytes = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i += 1) bytes[i] = raw.charCodeAt(i);
    return bytes.buffer;
  }

  function b64urlToUint8Array(value) {
    return new Uint8Array(b64urlToBuffer(value));
  }

  function bufferToB64url(buffer) {
    const bytes = new Uint8Array(buffer);
    let raw = '';
    for (const byte of bytes) raw += String.fromCharCode(byte);
    return btoa(raw).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
  }

  function credentialToJSON(credential) {
    const response = credential.response;
    const out = {
      id: credential.id,
      rawId: bufferToB64url(credential.rawId),
      type: credential.type,
      response: {
        clientDataJSON: bufferToB64url(response.clientDataJSON),
      },
    };
    if (response.authenticatorData) out.response.authenticatorData = bufferToB64url(response.authenticatorData);
    if (response.signature) out.response.signature = bufferToB64url(response.signature);
    if (response.userHandle) out.response.userHandle = bufferToB64url(response.userHandle);
    if (response.attestationObject) out.response.attestationObject = bufferToB64url(response.attestationObject);
    if (typeof response.getTransports === 'function') out.response.transports = response.getTransports();
    return out;
  }

  async function registerPasskeyForOrigin() {
    assertPhoneFeatureAvailable('Passkey registration');
    const lease = mobilePrivateLease;
    if (!mobilePrivateReady || !privateLeaseCurrent(lease)) throw privateScopeChangedError();
    await withStepUp({
      title: 'Confirm passkey registration',
      copy: 'Add a passkey for this CTM URL. Normal phone access stays paired; this is only needed when this browser does not already have a passkey for the current URL.',
      label: 'Verify & Add',
      action: async () => {
        if (!privateLeaseCurrent(lease)) throw privateScopeChangedError();
        const begin = await api('/api/auth/register-passkey', { method: 'POST', body: {} });
        if (!privateLeaseCurrent(lease)) throw privateScopeChangedError();
        const controller = new AbortController();
        privateRequestControllers.add(controller);
        let credential;
        try {
          credential = await navigator.credentials.create({
            publicKey: creationOptionsFromJSON(begin.options), signal: controller.signal,
          });
        } finally { privateRequestControllers.delete(controller); }
        if (!privateLeaseCurrent(lease)) throw privateScopeChangedError();
        await api('/api/auth/register-passkey', {
          method: 'POST',
          body: { response: credentialToJSON(credential) },
        });
        if (!privateLeaseCurrent(lease)) throw privateScopeChangedError();
        await refresh();
      },
    });
  }

  async function ensureMobileServiceWorker() {
    assertPhoneFeatureAvailable('Push notifications');
    if (!('serviceWorker' in navigator)) throw new Error('Service workers are not available in this browser.');
    return registerMobileServiceWorker();
  }

  function requestServiceWorkerActivation(registration) {
    const waiting = registration?.waiting;
    if (waiting && typeof waiting.postMessage === 'function') {
      waiting.postMessage({ type: 'CTM_SKIP_WAITING' });
    }
  }

  function watchServiceWorkerFreshness(registration, hadController) {
    if (!registration || registration.__ctmFreshnessWatch) return;
    registration.__ctmFreshnessWatch = true;
    registration.addEventListener('updatefound', () => {
      const worker = registration.installing;
      if (!worker) return;
      worker.addEventListener('statechange', () => {
        if (worker.state === 'installed' && navigator.serviceWorker.controller) {
          requestServiceWorkerActivation(registration);
        }
      });
    });
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (!hadController) return;
      let alreadyReloaded = false;
      try { alreadyReloaded = sessionStorage.getItem(SW_RELOAD_SESSION_KEY) === SW_RELOAD_SESSION_VALUE; } catch { /* expected: privacy mode may deny sessionStorage reads */ }
      if (alreadyReloaded) return;
      try { sessionStorage.setItem(SW_RELOAD_SESSION_KEY, SW_RELOAD_SESSION_VALUE); } catch { /* expected: privacy mode may deny sessionStorage writes */ }
      window.location.reload();
    }, { once: true });
  }

  async function registerMobileServiceWorker() {
    assertPhoneFeatureAvailable('Push notifications');
    if (!('serviceWorker' in navigator)) throw new Error('Service workers are not available in this browser.');
    const hadController = !!navigator.serviceWorker.controller;
    const registration = await navigator.serviceWorker.register('/m/sw.js', { scope: '/m/' });
    watchServiceWorkerFreshness(registration, hadController);
    requestServiceWorkerActivation(registration);
    try { await registration.update(); } catch {}
    requestServiceWorkerActivation(registration);
    return registration;
  }

  async function enableNotifications(originalLease) {
    return privatePushActions.enableNotifications(originalLease);
  }

  async function disableNotifications(originalLease) {
    return privatePushActions.disableNotifications(originalLease);
  }

  async function savePushSettings(originalLease) {
    return privatePushActions.savePushSettings(originalLease);
  }

  async function runSearch(query) {
    const clean = String(query || '').trim();
    const requestSeq = state.search.requestSeq + 1;
    state.search.requestSeq = requestSeq;
    state.search.query = String(query || '');
    state.search.error = '';
    if (clean.length < 2) {
      state.search.loading = false;
      state.search.hasSearched = false;
      state.search.lastQuery = '';
      state.search.results = [];
      state.search.total = 0;
      state.search.sources = null;
      state.search.semantic = null; state.search.machines = [];
      if (state.activeTab === 'search') renderSearch();
      return;
    }
    state.search.loading = true;
    state.search.hasSearched = true;
    state.search.lastQuery = clean;
    if (state.activeTab === 'search') renderSearch();
    try {
      const data = await api(`/api/sessions/search?q=${encodeURIComponent(clean)}&limit=30&scope=fleet`); // The phone search asks every computer, not just this coordinator's own DB
      if (requestSeq !== state.search.requestSeq) return;
      state.search.loading = false;
      state.search.results = Array.isArray(data.results) ? data.results : [];
      state.search.total = Number(data.total || state.search.results.length || 0);
      state.search.sources = data.sources || null;
      state.search.semantic = data.semantic || null; state.search.machines = Array.isArray(data.machines) ? data.machines : []; // The per-member fleet status the coverage lines read
      state.search.error = '';
    } catch (err) {
      if (requestSeq !== state.search.requestSeq) return;
      state.search.loading = false;
      state.search.results = [];
      state.search.total = 0;
      state.search.sources = null;
      state.search.semantic = null; state.search.machines = [];
      state.search.error = err.message || 'Search failed.';
    }
    if (state.activeTab === 'search') renderSearch();
  }

  // ── Machine surfaces (the remote-machine hub sessions) ──
  // The desktop presenter's field-for-field twin (public/js/core/session-commands.js): the same
  // /api/machines rows, the same card-state table, the same chip text and the same payload field.
  // Phone = desktop parity: no phone-only machine feature and no desktop-only machine feature.
  // `restarting` is the fourth state, exactly as on the desktop.
  const PHONE_MACHINE_CARD_STATES = Object.freeze(['reachable', 'unknown', 'unhealthy', 'restarting']);

  function phoneMachineFacts(row) {
    const meta = (row && (row.meta || row)) || {};
    return {
      machine: String(meta.machine || '').trim(),
      name: String(meta.machineName || meta.machine_name || '').trim(),
      health: String(meta.machineHealth || meta.machine_health || '').trim(), self: !!(meta.machineSelf || meta.machine_self), // box-name: a local row naming THIS box
    };
  }
  // This shell's twin of ReviewTarget.forSession (no window._ctmState here) — every review call site derives the owning box and passes it to ReviewTarget.url().
  function phoneReviewMachine(sessionId) { return phoneMachineFacts(findSession(sessionId)).machine || ''; }

  // '' for a local session, so local rows are byte-identical to their pre-hub render — unless the hub stamped machineSelf (box-name: the quiet self chip, no card, no health). The markup builder moved to box-filter.js (pure machineChipHtml) and this stays a one-line wrapper, so this frozen top-level function does not grow; '' when the classic script is absent.
  function phoneMachineChip(row) { return globalThis.CTMBoxFilter ? globalThis.CTMBoxFilter.machineChipHtml(phoneMachineFacts(row), esc) : ''; }

  // The same rule as the desktop presenter —
  // a reachable box whose Claude/Codex CLI is signed out names the agents it needs signed in
  // (`agents` = the hub's last-read {claude, codex, checkedAt} verdict). The option stays ENABLED:
  // shell sessions still work there and the hub refuses a signed-out agent create itself.
  const PHONE_MACHINE_AGENT_LABELS = { claude: 'Claude', codex: 'Codex' };

  function phoneMachineSignedOutAgents(machine) {
    const agents = machine && machine.agents;
    if (!agents || typeof agents !== 'object') return [];
    return ['claude', 'codex']
      .filter((key) => agents[key] === 'signed_out')
      .map((key) => PHONE_MACHINE_AGENT_LABELS[key]);
  }

  // The machine's NAME, read from the registry row (state.machines, the same array
  // phoneMachineOptionsHtml is called with — desktop machineSelectionName() does exactly this),
  // never from the option's rendered text, which carries the "◈ " glyph and may carry a
  // "— sign in: …" suffix. An id the list does not know reads "another machine", never the id.
  function phoneMachineDisplayName(machineId) {
    const id = String(machineId || '').trim();
    if (!id) return '';
    const row = (Array.isArray(state.machines) ? state.machines : [])
      .find((machine) => machine && String(machine.instanceId || '') === id);
    const lib = globalThis.CTMMachineLabel;
    return lib ? lib.nameOf(row, lib.ANOTHER) : String((row && row.displayName) || 'another machine');
  }

  // Reachable is selectable; unknown/unhealthy render DISABLED with their reason;
  // unreachable is ABSENT. The phone expresses the same three states as <option> attributes.
  function phoneMachineCardView(machine) {
    const health = String((machine && machine.health) || '').trim();
    if (PHONE_MACHINE_CARD_STATES.indexOf(health) === -1) return null;
    const id = String((machine && machine.instanceId) || '');
    if (!id) return null;
    const name = globalThis.CTMMachineLabel ? globalThis.CTMMachineLabel.nameOf(machine, globalThis.CTMMachineLabel.UNNAMED) : String((machine && machine.displayName) || 'Unnamed machine'); // The picker row names the box, never its id or dial url
    const reason = health === 'reachable'
      ? 'reachable'
      : health === 'unknown'
        ? 'health unknown — the box is not answering probes'
        : health === 'restarting' ? 'is restarting — reconnecting' : 'unhealthy — the box is up but its hub is degraded';
    const view = { id, name, health, reason, disabled: health !== 'reachable' };
    // Only a reachable box names an agent — a disabled option keeps its single reason.
    if (health === 'reachable') {
      const signInNeeded = phoneMachineSignedOutAgents(machine);
      if (signInNeeded.length) view.signInNeeded = signInNeeded;
    }
    return view;
  }

  // The hub's registry: the phone reads the same GET /api/machines the desktop does. A hub-less
  // (older) server 404s and the phone simply has no machines (no grid, no chip, no card).
  async function loadMachines() {
    try {
      const payload = await api('/api/machines');
      state.machines = Array.isArray(payload?.machines) ? payload.machines.filter((m) => m && m.instanceId) : [];
    } catch {
      state.machines = [];
    }
    return state.machines;
  }

  // The desktop rule (session-commands.js machinesWritableHere): registration is loopback-only
  // server-side, so off loopback the phone shows the list read-only instead of a form that 403s.
  // The phone's own loopback signal is the auth principal's isLoopback.
  function machinesWritableHere() {
    return state.auth?.isLoopback === true;
  }

  // The phone Machines page is public/m/machines.js — the twin of the desktop
  // machines-page.js (This Mac + every registry member, the same groups/badges/sparklines/actions,
  // the same Add dialog, Show a code, Leave pool, Join pool, New session here, "Sign in to <member>
  // too"). The old phone card here (register form, remove button, health line) is DELETED, not kept
  // beside it: the register form's legacy URL path lives in the Add dialog on both surfaces, exactly
  // as the desktop does.
  let phoneMachinesSurface = null;

  function phoneMachines() {
    if (phoneMachinesSurface) return phoneMachinesSurface;
    phoneMachinesSurface = window.CtmPhoneMachines?.create?.({
      $,
      document,
      esc,
      api,
      toast,
      loadMachines: (options) => loadMachines(options), standupSelf: () => state.standupSelf, // machines.js's self entry resolves THIS machine's name through the one chain with the live standup self (app.js sits at its line freeze: same line)
      afterRender: () => { phoneAccessMount(); phoneAccessTrustAllMount(); },
      openNewSessionSheet: (instanceId) => openNewSessionMachine(instanceId),
      confirm: (message) => window.confirm(message),
      now: () => Date.now(),
    }) || null;
    return phoneMachinesSurface;
  }

  // Renders (or re-renders) the Machines section inside #more-content. more.js owns that container and
  // rewrites it wholesale, so this runs again after each of its renders and the section node is reused.
  function renderPhoneMachinesCard() {
    const node = window.CtmMachineSurfaceLifecycle.render(phoneMachines(), $('more-content')) || null;
    // PHONE = DESKTOP PARITY — the same Access block the desktop card renders (trust
    // select, active grants + Revoke, open asks + the 4-way grant card / Deny, the last 20 audit lines). The card
    // markup itself is public/m/machines.js's; this mounts the access section into each rendered card.
    phoneAccessBind();
    phoneAccessTrustAllMount();
    loadPhoneAccess(state.machines).then(() => machinesPaintPending(phoneMachines(), phoneAccessState.pending, () => { phoneAccessMount(); phoneAccessTrustAllMount(); })).catch(() => {});
    return node;
  }

  // ── Phone access block (trust, grants, pending, audit) ───────
  // The phone twin of the desktop Machines page's Access block: the SAME shared markup, texts and
  // request bodies (public/js/machine-pool-shared.js — loaded by public/m/index.html before this
  // file), driven through the same routes, so a phone card and a desktop card can never disagree
  // about who may use this Mac. Only the class prefix and the delegated wiring are the phone's own.
  const PHONE_ACCESS_OPTS = { esc, classes: MACHINE_ACCESS_CLASSES_PHONE };
  const phoneAccessState = { trust: null, grants: [], pending: [], audit: {}, auditSummary: {}, pendingIndex: {} };

  /** A machine's effective policy — its own row, else the file default (shared rule). */
  function phoneAccessTrustValueFor(instanceId) {
    return machineEffectiveTrust(phoneAccessState.trust, instanceId);
  }

  function phoneAccessGrantsFor(instanceId) {
    return machineAccessRowsFor(phoneAccessState.grants, instanceId);
  }

  function phoneAccessPendingFor(instanceId) {
    return machineAccessRowsFor(phoneAccessState.pending, instanceId);
  }

  function phoneAccessApply(trust, grants) {
    phoneAccessState.trust = trust && typeof trust === 'object'
      ? {
        v: 1,
        default: MACHINES_PAGE_TRUST_VALUES.indexOf(String(trust.default || '')) !== -1 ? String(trust.default) : MACHINES_PAGE_TRUST_DEFAULT,
        machines: (trust.machines && typeof trust.machines === 'object') ? trust.machines : {},
      }
      : null;
    const rows = (grants && Array.isArray(grants.grants)) ? grants.grants : [];
    const pending = (grants && Array.isArray(grants.pending)) ? grants.pending : [];
    phoneAccessState.grants = rows;
    phoneAccessState.pending = pending;
    phoneAccessState.pendingIndex = {};
    for (const row of pending) {
      if (row && row.id) phoneAccessState.pendingIndex[String(row.id)] = row;
    }
    return true;
  }

  /** Trust + grants + one audit read per member. A hub without the routes leaves the block empty. */
  async function loadPhoneAccess(machines) {
    try {
      const [trust, grants] = await Promise.all([api('/api/hub-bridge/trust'), api('/api/hub-bridge/grants')]);
      phoneAccessApply(trust, grants);
    } catch {
      phoneAccessApply(null, null);
    }
    await machineLoadAccessAudits(Array.isArray(machines) ? machines : state.machines,
      (id) => api(`/api/hub-bridge/audit?${machineAuditQuery(id)}`), phoneAccessState.audit, phoneAccessState.auditSummary);
    return phoneAccessState;
  }

  function phoneAccessTrustAllHtml() {
    return machineTrustAllHtml(phoneAccessState.trust, PHONE_ACCESS_OPTS);
  }

  function phoneAccessBlockHtml(machine) {
    const id = String((machine && machine.instanceId) || '');
    if (!id) return '';
    // The label names the machine as its own card does — the server's ownerLabel through the ONE ladder, never the id (the rows below are THIS box's store for it, the phone's own /api/hub-bridge/grants).
    const label = globalThis.CTMMachineLabel ? globalThis.CTMMachineLabel.nameOf(machine, globalThis.CTMMachineLabel.UNNAMED) : String((machine && machine.displayName) || 'Unnamed machine'); // An id is never a name
    return hubBridgeLocalGrantsHeadingHtml(label, PHONE_ACCESS_OPTS.esc) + machineAccessBlockHtml(id, {
      trust: phoneAccessState.trust,
      grants: phoneAccessGrantsFor(id),
      pending: phoneAccessPendingFor(id),
      audit: Array.isArray(phoneAccessState.audit[id]) ? phoneAccessState.audit[id] : [],
      auditSummary: phoneAccessState.auditSummary[id],
      now: phoneMachinesNow(),
    }, PHONE_ACCESS_OPTS);
  }

  function phoneAccessPendingRow(pendingId) {
    return phoneAccessState.pendingIndex[String(pendingId || '')] || null;
  }

  /** Answer the ask: POST the grant its data-grant key names — the ask's own tier, scope and duration. */
  async function phoneAccessAllow(instanceId, pendingId, grant) {
    const row = phoneAccessPendingRow(pendingId);
    if (!row) { toast('That request is gone.'); return false; }
    try {
      await api(...hubBridgeAnswerCall(row, instanceId, grant));
    } catch {
      toast('Could not allow that request.');
      return false;
    }
    await phoneAccessRefresh();
    return true;
  }

  async function phoneAccessDeny(pendingId) {
    const key = String(pendingId || '');
    if (!key) return false;
    try {
      await api(hubBridgeDenyPath(key), { method: 'POST', body: {} });
    } catch {
      toast('Could not deny that request.');
      return false;
    }
    await phoneAccessRefresh();
    return true;
  }

  async function phoneAccessRevoke(instanceId, callerSessionId, tier) {
    try {
      await api('/api/hub-bridge/grants', { method: 'DELETE', body: hubBridgeRevokeBody(instanceId, callerSessionId, tier) });
    } catch {
      toast('Could not revoke that grant.');
      return false;
    }
    await phoneAccessRefresh();
    return true;
  }

  async function phoneAccessTrustChange(instanceId, value) {
    try {
      await api('/api/hub-bridge/trust', { method: 'PUT', body: hubBridgeTrustBody(instanceId, value) });
    } catch {
      toast('Could not save that setting.');
      return false;
    }
    await phoneAccessRefresh();
    return true;
  }

  async function phoneAccessTrustAll(on) {
    try {
      await api('/api/hub-bridge/trust', { method: 'PUT', body: hubBridgeTrustAllBody(on) });
    } catch {
      toast('Could not save that setting.');
      return false;
    }
    await phoneAccessRefresh();
    return true;
  }

  async function phoneAccessRefresh() {
    await loadPhoneAccess(state.machines);
    machinesPaintPending(phoneMachines(), phoneAccessState.pending, phoneAccessMount);
    return true;
  }

  /** Mount (or repaint) the access section on every member card the phone Machines page rendered. */
  function phoneAccessMount() {
    const content = $('more-content');
    if (!content || typeof content.querySelectorAll !== 'function') return 0;
    const cards = content.querySelectorAll('.mp-card[data-machine-id]') || [];
    let mounted = 0;
    for (let i = 0; i < cards.length; i += 1) {
      const card = cards[i];
      // This Mac is not a pool member (its `mp-self` card carries an id, so the skip is by class, as on the desktop).
      if (String(card.className || '').split(/\s+/).includes('mp-self')) continue;
      const id = String((card.getAttribute && card.getAttribute('data-machine-id')) || card.dataset?.machineId || '');
      if (!id) continue;
      const nameNode = typeof card.querySelector === 'function' ? card.querySelector('.mp-name') : null;   // The label is the card's own name field (the shared card shell renders it)
      // The block lives INSIDE the card's own `[data-section="access"]` — the shared
      // card shell renders that section a `<div data-el="B23">` mount node, as the desktop card does.
      // (The `.mp-access-mount` append is the fallback for a card that predates the section.)
      let node = typeof card.querySelector === 'function' ? (card.querySelector('[data-section="access"] [data-el="B23"]') || card.querySelector('.mp-access-mount')) : null;
      if (!node) {
        node = document.createElement('div');
        node.className = 'mp-access-mount';
        card.appendChild(node);
      }
      node.innerHTML = phoneAccessBlockHtml({ instanceId: id, displayName: String((nameNode && nameNode.value) || '') });
      mounted += 1;
    }
    return mounted;
  }

  // ONE delegated pair of listeners for the whole phone surface: the More container is rewritten
  // wholesale and the session detail is a different subtree, so per-node listeners would be lost. The
  // hooks are the shared ones (public/js/machine-pool-shared.js), so the phone and the desktop bind
  // the same markup. Capture phase, so a control inside a card never also opens the card.
  function phoneAccessBind() {
    if (typeof document === 'undefined' || typeof document.addEventListener !== 'function') return false;
    if (document.__ctmPhoneAccessBound) return false;
    document.__ctmPhoneAccessBound = true;
    document.addEventListener('change', (event) => {
      const node = event.target && typeof event.target.closest === 'function'
        ? event.target.closest(HUB_BRIDGE_TRUST_HOOK) : null;
      if (!node || typeof node.getAttribute !== 'function') return;
      if (node.hasAttribute && node.hasAttribute('data-hub-bridge-trust-all')) { phoneAccessTrustAll(!!event.target.checked); return; }
      phoneAccessTrustChange(node.getAttribute('data-hub-bridge-trust'), event.target.value);
    }, true);
    document.addEventListener('click', (event) => {
      const node = event.target && typeof event.target.closest === 'function'
        ? event.target.closest(HUB_BRIDGE_ACTION_HOOK) : null;
      if (!node || typeof node.getAttribute !== 'function') return;
      if (typeof event.stopPropagation === 'function') event.stopPropagation();
      const action = node.getAttribute('data-hub-bridge');
      if (action === 'allow') phoneAccessAllow(node.getAttribute('data-machine-id'), node.getAttribute('data-pending-id'), node.getAttribute('data-grant'));
      else if (action === 'deny') phoneAccessDeny(node.getAttribute('data-pending-id'));
      else if (action === 'revoke') phoneAccessRevoke(node.getAttribute('data-machine-id'), node.getAttribute('data-session-id'), node.getAttribute('data-tier'));
    }, true);
    machineAuditBind(document, { request: (path, init) => api(path, init), onCleared: () => phoneAccessRefresh() });
    return true;
  }

  // ── On the phone: the same banner sentence, in the session detail ─────────────────────────
  /** The open ask that belongs to the session the detail view is showing, if there is one. */
  function phoneAccessBannerRow() {
    const sid = String(state.activeSession?.id || '');
    if (!sid) return null;
    for (const key of Object.keys(phoneAccessState.pendingIndex)) {
      const row = phoneAccessState.pendingIndex[key];
      if (row && String(row.callerSessionId || '') === sid) return row;
    }
    return null;
  }

  /** The detail view's banner slot: beside #detail-alert, above the message list. */
  function phoneAccessBannerHost() {
    const alert = $('detail-alert');
    const messages = $('detail-messages');
    const host = (alert && alert.parentNode) || (messages && messages.parentNode) || null;
    return { host, before: (messages && messages.parentNode === host) ? messages : null };
  }

  function phoneAccessPaintBanner() {
    const slot = phoneAccessBannerHost();
    if (!slot.host || typeof document === 'undefined' || typeof document.createElement !== 'function') return 0;
    const row = phoneAccessBannerRow();
    const existing = typeof slot.host.querySelector === 'function' ? slot.host.querySelector('.mp-approval-banner') : null;
    // × through the shared store, key = the ask row id, so a new ask re-shows.
    const rowKey = String((row && row.id) || '');
    if (!row || window.CtmNoticeDismiss?.isDismissed?.('mp-approval-banner', rowKey)) {
      if (existing && existing.parentNode) existing.parentNode.removeChild(existing);
      return 0;
    }
    let node = existing;
    if (!node) {
      node = document.createElement('section');
      node.className = 'detail-alert mp-approval-banner phone-notice phone-notice--stacked phone-notice--danger';
      if (typeof slot.host.insertBefore === 'function' && slot.before) slot.host.insertBefore(node, slot.before);
      else if (typeof slot.host.appendChild === 'function') slot.host.appendChild(node);
    }
    node.hidden = false;
    node.setAttribute('data-pending-id', String(row.id || ''));
    node.innerHTML = hubBridgeBannerHtml(row, PHONE_ACCESS_OPTS);
    window.CTMSessionChrome?.mountNoticeDismiss?.(node, { id: 'mp-approval-banner', key: rowKey, label: 'Dismiss approval banner' });
    return 1;
  }

  /** Re-read the open asks when the detail view opens, so a banner is there before any frame. */
  async function phoneAccessSeedBanners() {
    try {
      const grants = await api('/api/hub-bridge/grants');
      phoneAccessApply(phoneAccessState.trust, grants);
    } catch {
      // HANDLE: an unreadable hub seeds nothing; the next frame or card open re-reads.
    }
    phoneAccessPaintBanner();
    return true;
  }

  /** The phone's half of the fan-out: repaint the banner, and the Access block when it is on screen. */
  function phoneAccessOnFrame(msg) {
    const type = String((msg && msg.type) || '');
    if (type === 'hub-bridge-pending') {
      const row = msg && msg.pending;
      if (row && row.id) phoneAccessState.pendingIndex[String(row.id)] = row;
    } else if (type === 'hub-bridge-pending-cleared') {
      for (const id of ((msg && Array.isArray(msg.ids)) ? msg.ids : [])) delete phoneAccessState.pendingIndex[String(id || '')];
    } else {
      return false;
    }
    phoneAccessPaintBanner();
    const content = $('more-content');
    if (content && typeof content.querySelectorAll === 'function' && content.querySelectorAll('.mp-card').length) {
      phoneAccessRefresh().catch(() => {});
    }
    return true;
  }

  // The page-level "Trust all my machines" switch lives in the ONE Fleet settings
  // section — the desktop's own home for it — which m/machines.js renders inside the Machines card.
  // Its `[data-fleet-trust]` mount node is rendered whether or not the switch has been read yet.
  function phoneAccessTrustAllMount() {
    const card = $('phone-machines-card');
    if (!card || typeof card.querySelector !== 'function') return false;
    const host = card.querySelector('[data-fleet-settings] [data-fleet-trust]');
    if (!host || typeof host !== 'object') return false;
    if (typeof host.querySelector === 'function' && host.querySelector('.mp-access-trust-all')) return true;
    host.innerHTML = phoneAccessTrustAllHtml();
    return true;
  }

  // ── The picker — <select> at N <= 4, the search sheet above it ─────────────────────
  // The one clock read for the picker. Named, so a test drives it instead of the
  // page's real clock.
  function phoneMachinesNow() {
    return Date.now();
  }
  // N = This Mac + the visible registry rows. At or below MACHINE_PICKER_CARD_LIMIT the phone
  // keeps the one-tap <select>: its option text carries the load line when the hub has a fresh
  // sample, because a phone option row is short enough for it ("◈ box-a — CPU 12% · 3 running");
  // when the sample is stale or absent the option keeps the bare "◈ Name" text, so a hub that
  // sends no samples renders exactly what it rendered before. Above the limit the picker is the
  // search sheet (search, groups, offline disabled with "last seen …").
  function phoneMachineOptionsHtml(machines, now) {
    const selfName = globalThis.CTMBoxFilter?.selfLabel?.(state.standupSelf, phoneSelfOriginRow()) || 'This computer'; // The serving machine names itself (standup.self -> origin row -> "This computer"); never a literal
    const views = (Array.isArray(machines) ? machines : []).filter((m) => m && m.instanceId).map(phoneMachineCardView).filter(Boolean);
    const items = [`<option value="">${esc(selfName)}</option>`]
      .concat(views.map((view) => {
        // '' when nothing is signed out, so the option text is byte-identical to its former self.
        const signIn = !view.disabled && Array.isArray(view.signInNeeded) && view.signInNeeded.length
          ? ` — sign in: ${view.signInNeeded.join(', ')}`
          : '';
        const machine = (Array.isArray(machines) ? machines : []).find((m) => String(m?.instanceId || '') === view.id);
        // machineLoadLine is the shared copy (public/js/machine-pool-shared.js), loaded by
        // public/m/index.html before this file — the same global the desktop picker calls.
        const load = !view.disabled && machine ? machineLoadLine(machine, now) : '';
        // A stale/absent sample yields 'stats stale' or '' — neither earns a place in a one-line option.
        const loadText = load && load !== 'stats stale' ? ` — ${load}` : '';
        return `<option value="${esc(view.id)}"${view.disabled ? ' disabled' : ''}>${esc(view.disabled ? `◈ ${view.name} — ${view.reason}` : `◈ ${view.name}${loadText}${signIn}`)}</option>`;
      }));
    return { views, html: items.join('') };
  }

  function phoneMachinePickerMode(machines) {
    return window.CtmPhoneMachines?.pickerMode?.(machines) || 'select';
  }

  async function openNewSessionSheet() {
    if (!phonePolicy.phoneCan(state.auth, 'newSession')) {
      toast(phonePolicy.phoneScopeHint('create', state.auth?.tokenLabel || ''));
      return;
    }
    const select = $('new-session-project');
    select.innerHTML = phoneProjectOptionsHtml(state.projects);
    state.newSessionLocalCwd = '';
    phoneMachineSetHint('');
    // The machine choice is fetched per open, exactly like the desktop modal.
    // With zero renderable machines the field stays hidden and the sheet is unchanged.
    // Above MACHINE_PICKER_CARD_LIMIT machines the field becomes the search sheet
    // — the <select> stays as the value store (hidden), and the row above it opens the sheet.
    const machineField = $('new-session-machine-field');
    const machineSelect = $('new-session-machine');
    const machineRow = $('new-session-machine-row');
    if (machineSelect) machineSelect.innerHTML = `<option value="">${esc(globalThis.CTMBoxFilter?.selfLabel?.(state.standupSelf, phoneSelfOriginRow()) || 'This computer')}</option>`; // The picker's restore option names THIS machine
    if (machineField) machineField.hidden = true;
    const machines = await loadMachines();
    if (machineSelect) {
      const { views, html } = phoneMachineOptionsHtml(machines, phoneMachinesNow());
      machineSelect.innerHTML = html;
      if (machineField) machineField.hidden = views.length === 0;
      phoneMachineSetPickerMode(views.length ? phoneMachinePickerMode(machines) : 'select');
    }
    if (machineRow) machineRow.hidden = true;
    $('new-session-sheet').hidden = false;
  }

  // The picker's mode decides which of the two controls is visible; the <select> is always the value
  // holder, so createSession's `$('new-session-machine').value` read never changes.
  function phoneMachineSetPickerMode(mode) {
    const search = mode === 'search';
    const machineSelect = $('new-session-machine');
    const machineRow = $('new-session-machine-row');
    if (machineSelect) machineSelect.hidden = search;
    if (machineRow) {
      machineRow.hidden = !search;
      machineRow.textContent = phoneMachineSelectedLabel();
    }
    return search;
  }

  function phoneMachineSelectedLabel() {
    const id = String($('new-session-machine')?.value || '').trim();
    return id ? `◈ ${phoneMachineDisplayName(id)}` : `◈ ${globalThis.CTMBoxFilter?.selfLabel?.(state.standupSelf, phoneSelfOriginRow()) || 'This computer'}`; // No box chosen means THIS machine, named by the snapshot
  }

  // "New session here" from the Machines page opens the EXISTING new-session sheet
  // and selects that machine. One create path, exactly as the desktop page's machinesPageNewSessionHere.
  async function openNewSessionMachine(instanceId) {
    await openNewSessionSheet();
    const machineSelect = $('new-session-machine');
    const id = String(instanceId || '').trim();
    if (!machineSelect || machineSelect.hidden || !id) return false;
    machineSelect.value = id;
    phoneMachineSetPickerMode(phoneMachinePickerMode(state.machines));
    await onPhoneMachineChange();
    return true;
  }

  // ── The machine search sheet (N > MACHINE_PICKER_CARD_LIMIT) ───────────────────────
  let phoneMachineSheetOpen = false;

  function renderPhoneMachineSearchSheet(query) {
    const list = $('machine-search-list');
    if (!list) return false;
    const now = phoneMachinesNow();
    const selected = String($('new-session-machine')?.value || '').trim();
    list.innerHTML = window.CtmPhoneMachines?.sheetListHtml?.(state.machines, query, selected, now) || '';
    const count = $('machine-search-count');
    if (count) {
      const groups = window.CtmPhoneMachines?.sheetGroups?.(state.machines, query, now) || [];
      const total = groups.reduce((sum, group) => sum + group.rows.length, 0);
      count.textContent = total
        ? `${total} machine${total === 1 ? '' : 's'}`
        : 'No machine matches that search.';
    }
    return true;
  }

  function openPhoneMachineSearchSheet() {
    const backdrop = $('machine-search-sheet');
    if (!backdrop) return false;
    const input = $('machine-search-input');
    if (input) input.value = '';
    renderPhoneMachineSearchSheet('');
    backdrop.hidden = false;
    phoneMachineSheetOpen = true;
    if (input && typeof input.focus === 'function') input.focus();
    return true;
  }

  function closePhoneMachineSearchSheet() {
    const backdrop = $('machine-search-sheet');
    if (backdrop) backdrop.hidden = true;
    phoneMachineSheetOpen = false;
    return true;
  }

  function bindPhoneMachineSearchSheet() {
    const input = $('machine-search-input');
    if (input) input.addEventListener('input', () => renderPhoneMachineSearchSheet(input.value));
    $('machine-search-close')?.addEventListener('click', () => closePhoneMachineSearchSheet());
    $('machine-search-sheet')?.addEventListener('click', (event) => {
      if (event.target === $('machine-search-sheet')) closePhoneMachineSearchSheet();
    });
    $('machine-search-list')?.addEventListener('click', async (event) => {
      const row = event.target?.closest?.('[data-machine-pick]');
      if (!row || row.disabled) return;
      event.preventDefault();
      const machineSelect = $('new-session-machine');
      if (!machineSelect) return;
      machineSelect.value = row.getAttribute('data-machine-pick') || '';
      phoneMachineSetPickerMode('search');
      closePhoneMachineSearchSheet();
      await onPhoneMachineChange();
    });
    $('new-session-machine-row')?.addEventListener('click', (event) => {
      event.preventDefault();
      openPhoneMachineSearchSheet();
    });
  }

  function phoneProjectOptionsHtml(projects) {
    const rows = Array.isArray(projects) ? projects : [];
    return rows.length
      ? rows.map((project) => `<option value="${esc(project.path || project.cwd || project.name)}">${esc(project.name || compactPath(project.path || project.cwd))}</option>`).join('')
      : '<option value="">Home</option>';
  }

  function phoneMachineSetHint(text, warn) {
    const hint = $('new-session-machine-hint');
    if (!hint) return;
    hint.textContent = text || '';
    hint.hidden = !text;
    hint.classList.toggle('warn', !!warn);
  }

  // Desktop parity (_selectMachineCard + nsMachineAfterProjectsLoaded): the project list
  // belongs to the selected machine. A box lists the BOX's projects (GET /api/projects?machine=)
  // and prefills the checkout whose gitRemoteKey equals the key of the project picked on this Mac
  // (plain equality: the server normalizes); "This Mac" restores the local list and project. An
  // answer for a machine that is no longer selected is dropped, so a box path never lands under
  // "This Mac" (or under another box).
  async function onPhoneMachineChange() {
    const machineSelect = $('new-session-machine');
    const select = $('new-session-project');
    if (!machineSelect || !select) return;
    const machine = String(machineSelect.value || '').trim();
    if (!machine) {
      select.innerHTML = phoneProjectOptionsHtml(state.projects);
      if (state.newSessionLocalCwd) select.value = state.newSessionLocalCwd;
      state.newSessionLocalCwd = '';
      phoneMachineSetHint('');
      return;
    }
    if (!state.newSessionLocalCwd) state.newSessionLocalCwd = String(select.value || '');
    // The registry row's own name ('' only for an unknown id, which falls back to the id itself):
    // never the option's rendered text, which carries "◈ " and possibly "— sign in: …".
    const name = phoneMachineDisplayName(machine);
    select.innerHTML = '';
    phoneMachineSetHint(`Loading projects on ${name}…`);
    let rows = null; let recent = null;
    try {
      // The box project list and the box recency read are issued together;
      // a failed recency read settles to null -> [] and never raises a hint of its own (UNKNOWN is
      // not "empty"), so only the project read can fail this branch.
      [rows, recent] = await Promise.all([
        api(`/api/projects?machine=${encodeURIComponent(machine)}`),
        api(`/api/recent-sessions?limit=200&machine=${encodeURIComponent(machine)}&owner=self`).catch(() => null /* expected: box recency read failed — UNKNOWN, not an empty list */),
      ]);
    } catch (err) {
      if (String($('new-session-machine')?.value || '').trim() !== machine) return;
      phoneMachineSetHint(`Could not list projects on ${name}: ${err?.message || err}`, true);
      return;
    }
    if (String($('new-session-machine')?.value || '').trim() !== machine) return;
    rows = Array.isArray(rows) ? rows : (Array.isArray(rows?.projects) ? rows.projects : []);
    const recentRows = Array.isArray(recent) ? recent : (Array.isArray(recent?.sessions) ? recent.sessions : []);
    // The box folders come first in recency order; the server order holds for the rest.
    const folders = machineRecentFolders(recentRows, []);
    const rank = new Map(folders.map((entry, index) => [entry.path, index]));
    const ordered = rows.filter((row) => row && rank.has(row.path || row.cwd)).sort((a, b) => rank.get(a.path || a.cwd) - rank.get(b.path || b.cwd));
    rows.forEach((row) => { if (!row || !rank.has(row.path || row.cwd)) ordered.push(row); });
    // Via the shared helpers: the same-repo checkout wins, else the box's last-used folder.
    const local = (Array.isArray(state.projects) ? state.projects : []).find((project) => project && (project.path || project.cwd) === state.newSessionLocalCwd);
    const localKey = String(local?.gitRemoteKey || '');
    const def = machineDefaultFolder({ localKey, boxRows: ordered, folders });
    if (def.path && !ordered.some((row) => String(row?.path || row?.cwd || '') === def.path)) ordered.unshift({ path: def.path });
    select.innerHTML = phoneProjectOptionsHtml(ordered); if (state.projectsError && (await loadProjects(), state.projectsError)) return phoneMachineSetHint(`Couldn't read the project lists right now — pick the folder on ${name}.`, true); // Retry this device's list; a failed read is UNKNOWN, never "no checkout"
    if (def.path) select.value = def.path;
    const hint = machineDefaultFolderHint(def, name, localKey);
    phoneMachineSetHint(hint === null ? `No checkout on ${name} carries this project's git remote — pick a folder on that box.` : hint, hint === null);
  }

  async function createSession(event) {
    event.preventDefault();
    const lease = mobilePrivateLease;
    if (!privateLeaseCurrent(lease)) return false;
    const cwd = $('new-session-project').value || undefined;
    const agentSelect = $('new-session-agent');
    const agent = agentSelect.value;
    const agentLabel = agentSelect.selectedOptions?.[0]?.textContent?.trim() || agent;
    const prompt = $('new-session-prompt').value.trim();
    const isMemda = agent === 'memda';
    // The DeepSeek Harness is a conv-only ACP agent — same create frame as desktop
    // (`cmd:'dsh'`, `agentType:'dsh'`, no CLI args). Its first turn is typed in the composer.
    const isDsh = agent === 'dsh';
    const cmd = agent === 'codex'
      ? 'codex'
      : agent === 'gemini'
        ? 'gemini'
        : agent === 'shell'
          ? undefined
          : isMemda
            ? 'memda'
            : isDsh ? 'dsh' : 'claude';
    const args = prompt && !isMemda && !isDsh ? [prompt] : [];
    // The machine chosen in the sheet travels with the create frame as `machine`;
    // '' is this Mac and the field is omitted, so a local create frame is unchanged.
    const machine = ($('new-session-machine')?.value || '').trim();
    const request = Object.freeze({ cwd, agent, agentLabel, prompt, isMemda, isDsh, cmd, args: Object.freeze(args.slice()), machine });
    const action = async () => {
      if (!privateLeaseCurrent(lease)) throw privateScopeChangedError();
      const id = randomId();
      const payload = { type: 'create', id, cwd: request.cwd, cmd: request.cmd, args: request.args.slice() };
      if (request.machine) payload.machine = request.machine;
      if (request.isMemda) {
        Object.assign(payload, {
          label: 'Memda Coding', agentType: 'memda', agentMode: 'coding', agentKind: 'memda-coding',
          taskType: 'coding', _skipProjectConfig: true,
        });
        if (request.prompt) payload.initialMessage = request.prompt;
      }
      if (request.isDsh) Object.assign(payload, { label: request.agentLabel || 'DeepSeek Harness', agentType: 'dsh' });
      await sendWs(payload);
      if (!privateLeaseCurrent(lease)) throw privateScopeChangedError();
      $('new-session-sheet').hidden = true;
      await refresh();
      if (!privateLeaseCurrent(lease)) throw privateScopeChangedError();
      const card = { id, title: request.agentLabel, cwd: request.cwd, agent: request.agent, status: 'running' };
      state.sessions.unshift(card);
      openDetail(id);
    };
    await action();
    if (!privateLeaseCurrent(lease)) return false;
    return true;
  }

  // Transient messages live in their own status element; the connection chip shows connection state only.
  let toastTimer = 0;
  function toast(message) {
    const el = $('app-toast');
    if (!el) return;
    el.textContent = String(message ?? '');
    el.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { el.hidden = true; }, 4000);
  }

  // Back gesture. Every open overlay (session screen, review, bottom sheet) holds exactly one history
  // entry. A DOM observer keeps `held` equal to the number of open overlays, so any open/close path -- tap,
  // code, deep link -- stays in sync; popstate closes the top-most overlay without leaving /m/.
  const hiddenSheet = (id) => ({ id, attr: 'hidden', isOpen: () => { const el = $(id); return !!el && !el.hidden; } });
  const OVERLAYS = [
    { ...hiddenSheet('native-subagent-review'), close: () => window.CTMNativeSubagentReview?.close() },
    { ...hiddenSheet('workflow-route-sheet'), close: () => closeWorkflowRouteSheet('cancel') },
    { ...hiddenSheet('model-picker-sheet'), close: () => closeModelPicker() },
    { ...hiddenSheet('machine-search-sheet'), close: () => closePhoneMachineSearchSheet() },
    { ...hiddenSheet('review-sheet'), close: () => closeReviewSheet() },
    { ...hiddenSheet('review-comment-sheet'), close: () => { $('review-comment-sheet').hidden = true; } },
    { ...hiddenSheet('queue-builder-sheet'), close: () => closeQueueBuilder() },
    { ...hiddenSheet('worktree-finish-sheet'), close: () => closeWorktreeFinishSheet() },
    { ...hiddenSheet('new-session-sheet'), close: () => { $('new-session-sheet').hidden = true; } },
    {
      id: 'review-view', attr: 'class',
      isOpen: () => !!$('review-view')?.classList.contains('active'),
      close: () => {
        const from = state.review.fromSessionId;
        closeReview();
        if (from) openDetail(from).catch(() => {});
      },
    },
    { id: 'detail-view', attr: 'class', isOpen: () => isDetailOpen(), close: () => closeDetail() },
  ];

  const overlayNavigation = window.CTMMobileOverlayNavigation.createOverlayNavigation({ window, overlays: OVERLAYS });

  function installOverlayNav() {
    overlayNavigation.install();
  }

  function bindEvents() {
    mobileNativeSubagentReviewAdapter = window.CTMNativeSubagentReview?.createMobileAdapter({
      getLease: () => mobilePrivateLease, getRuntime: () => mobilePrivateStateRuntime,
      isReady: () => mobilePrivateReady, privateLeaseCurrent, api,
      getLeadLabel: (id) => state.sessions.find((session) => session.id === id)?.title,
      openDetail,
    }) || null;
    document.addEventListener('click', handlePrimaryNavClick, true); window.CTMMobileSessionGroups?.install?.({ request: (path, options) => api(path, options), getState: () => state, esc, render, toast, captureLease: () => mobilePrivateLease, isCurrent: privateLeaseCurrent, runAuthorizedAction: (...args) => privateQueueActions.runMutation(...args), responseErrorCode, bucketOf: cardBucket, overlays: OVERLAYS, toggleGroup: (id, event) => sessionPins.toggleGroup(id, event) }); // The phone's group-action sheet, installed BEFORE installOverlayNav() below so its descriptor is in OVERLAYS when the back-gesture observer is built; the GROUP PIN is sessionPins.toggleGroup, so the phone keeps ONE writer of PUT /api/session-groups/:id; line-neutral (public/m/app.js sits exactly at its file-size freeze)
    document.body.addEventListener('click', (event) => {
      if (event.defaultPrevented) return;
      // A tap on anything inside the home branch list dismisses the sheet before its target action runs.
      if (state.reviewSheet.open && state.reviewSheet.kind === 'worktrees' && eventPathClosest(event, '#review-sheet-list button')) {
        closeReviewSheet();
      }
      const finish = eventPathClosest(event, '[data-worktree-finish]');
      if (finish) {
        event.preventDefault();
        event.stopPropagation();
        openWorktreeFinishSheetFromElement(finish);
        return;
      }
      const pin = eventPathClosest(event, '[data-phone-session-pin]');
      if (pin) {
        event.preventDefault();
        event.stopPropagation();
        if (document.activeElement !== pin) pin.focus({ preventScroll: true });
        void sessionPins.toggle(pin.dataset.phoneSessionPin, event);
        return;
      }
      const wake = eventPathClosest(event, '[data-wake-session]');
      if (wake) {
        event.preventDefault();
        event.stopPropagation();
        wakeMobileSessionById(wake.dataset.wakeSession).catch((err) => toast(err?.message || 'Could not wake session.'));
        return;
      }
      const inactiveToggle = eventPathClosest(event, '[data-home-inactive-toggle]');
      if (inactiveToggle) {
        event.preventDefault();
        event.stopPropagation();
        if (!state.homeSearchQuery) toggleHomeInactive();
        return;
      }
      const workerToggle = eventPathClosest(event, '[data-home-worker-toggle]');
      if (workerToggle) {
        event.preventDefault();
        event.stopPropagation();
        toggleHomeWorkerGroup(workerToggle.dataset.homeWorkerToggle, workerToggle.getAttribute('aria-expanded') === 'true');
        return;
      }
      const worktreeSheet = eventPathClosest(event, '[data-open-worktree-sheet]');
      if (worktreeSheet) {
        event.preventDefault();
        event.stopPropagation();
        openWorktreeSheet();
        return;
      }
      const authAction = eventPathClosest(event, '[data-mobile-auth-action]');
      if (authAction) {
        event.preventDefault();
        event.stopPropagation();
        if (authAction.dataset.mobileAuthAction === 'pair') overlayNavigation.navigate('/m/claim?auto=1');
        else openMobileAuthPage(state.authActionReason || 'missing_token');
        return;
      }
      const retire = eventPathClosest(event, '[data-retire-worker], [data-retire-lead], [data-retire-ids]');
      if (retire) {
        event.preventDefault();
        event.stopPropagation();
        const body = retire.dataset.retireWorker ? { ids: [retire.dataset.retireWorker] }
          : retire.dataset.retireLead ? { lead: retire.dataset.retireLead }
          : { ids: String(retire.dataset.retireIds || '').split(',').filter(Boolean) };
        retireWorkers(body).catch((err) => toast(err?.message || 'Could not clear workers. Nothing was cleared — try again.'));
        return;
      } const nativeHide = eventPathClosest(event, '[data-native-hide]'); if (nativeHide) { event.preventDefault(); event.stopPropagation(); const parts = String(nativeHide.dataset.nativeHide || '').split('|'); const hideLead = parts[0]; const hideKey = parts.slice(1).join('|'); const mins = Math.max(0, Math.round((Date.now() - (Number(nativeHide.dataset.nativeLastActivityMs) || 0)) / 60000)); if (nativeHide.dataset.nativeLive === '1' && !confirm(`Still working — last activity ${mins} min ago. Hide it? It keeps running and its lead still gets the result.`)) return; api('/api/sessions/' + encodeURIComponent(hideLead) + '/native-subagents/clear', { method: 'POST', body: { keys: [hideKey] } }).then(() => scheduleRefresh(0), (err) => toast(err?.message || 'Could not hide subagent.')); return; } // The per-row × on a native subagent row, placed BEFORE the native-review branch so the × never opens the child transcript. A live (running) row confirms first; Cancel changes nothing. Hides BY KEY through the one authenticated api() path, then refreshes like the group clear. Appended to an existing line: public/m/app.js is line-frozen (net 0).
      const nativeReview = eventPathClosest(event, '[data-native-review-lead][data-native-review-key]');
      if (nativeReview) {
        event.preventDefault(); event.stopPropagation();
        openNativeSubagentReview(nativeReview);
        return;
      }
      const open = eventPathClosest(event, '[data-open-session-action], [data-open-session], [data-open-worktree-session]');
      if (open) {
        // A tap that resolves to the row but lands on its Wake button is the Wake tap, never an open.
        const wakeAtPoint = eventClosest(event, '[data-wake-session]') || statusRowActionAtEventPoint(open, event);
        if (wakeAtPoint?.dataset?.wakeSession) {
          wakeMobileSessionById(wakeAtPoint.dataset.wakeSession).catch((err) => toast(err?.message || 'Could not wake session.'));
          return;
        }
        openDetail(open.dataset.openSessionAction || open.dataset.openSession || open.dataset.openWorktreeSession);
      }
    });
    document.body.addEventListener('keydown', handleNativeSubagentReviewKeydown, true);
    document.body.addEventListener('keydown', handleOpenSessionKeydown);
    $('connection-chip')?.addEventListener('click', (event) => {
      event.preventDefault();
      if (!mobilePrivateReady && state.auth?.authenticated) {
        retryPrivateStatePreparation().catch(() => {});
        return;
      }
      if (!state.auth?.authenticated) {
        openMobileAuthPage(state.authActionReason || 'missing_token');
        return;
      }
      refresh().catch((err) => toast(err?.message || 'Unable to refresh CTM.'));
    });
    $('refresh-btn').addEventListener('click', refresh);
    $('app-reload-now-btn')?.addEventListener('click', () => reloadForInstalledUpdate('banner'));
    // The same one action the desktop banner's Resume button posts.
    $('host-dead-resume-btn')?.addEventListener('click', () => { void resumeHostDeadSessions(); });
    $('detail-back').addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      closeDetail();
    });
    $('review-back')?.addEventListener('click', closeReview);
    $('review-approve')?.addEventListener('click', () => { setReviewVerdict('approve'); sendReviewBack(); });
    $('review-request')?.addEventListener('click', () => { setReviewVerdict('request_changes'); sendReviewBack(); });
    $('review-files-btn')?.addEventListener('click', () => openReviewSheet('files'));
    $('review-base-btn')?.addEventListener('click', () => openReviewSheet('base'));
    $('review-sheet-close')?.addEventListener('click', closeReviewSheet);
    $('approval-request-sheet')?.addEventListener('click', (event) => {
      if (event.target?.id === 'approval-request-sheet') { closeApprovalRequestSheet(); return; }
      const close = event.target.closest?.('[data-approval-sheet-close]');
      if (close) { event.preventDefault(); closeApprovalRequestSheet(); return; }
      const dismiss = event.target.closest?.('[data-detail-alert-dismiss]');
      if (dismiss) {
        event.preventDefault();
        event.stopPropagation();
        closeApprovalRequestSheet();
        dismissStatusCardToIdle(dismiss.dataset.detailAlertDismiss || state.activeSession?.id).catch((err) => {
          setControlStatus(err?.message || 'Could not dismiss attention status.', 'error');
        });
        return;
      }
    });
    $('review-sheet')?.addEventListener('click', (e) => {
      if (e.target.id === 'review-sheet') return closeReviewSheet();              // backdrop tap
      const f = e.target.closest('[data-rv-file]'); if (f) { selectReviewFile(f.dataset.rvFile); return closeReviewSheet(); }
      const b = e.target.closest('[data-rv-base]'); if (b) { state.review.base = b.dataset.rvBase; closeReviewSheet(); state.review.loading = true; renderReview(); loadReviewDiff(++state.review.requestSeq); }
    });
    $('review-body')?.addEventListener('click', (e) => {
      const scope = e.target.closest('[data-rv-comment-scope]');
      if (scope) { openCommentComposer({ scope: scope.dataset.rvCommentScope, file: state.review.activeFile }); return; }
      const line = e.target.closest('.rv-line'); if (!line || !state.review.activeFile) return;
      openCommentComposer({ file: state.review.activeFile, line: Number(line.dataset.line) || 1, side: line.dataset.side || 'new' });
    });
    $('rv-comment-save')?.addEventListener('click', () => saveReviewComment().catch(err => setReviewStatus(err?.message || 'Could not save comment.', 'error')));
    $('rv-comment-cancel')?.addEventListener('click', () => { $('review-comment-sheet').hidden = true; });
    $('review-comment-sheet')?.addEventListener('click', (e) => { if (e.target.id === 'review-comment-sheet') $('review-comment-sheet').hidden = true; });
    $('detail-title')?.addEventListener('dblclick', startDetailTitleEdit);
    $('detail-title')?.addEventListener('pointerup', handleDetailTitlePointerUp);
    $('detail-title')?.addEventListener('keydown', handleDetailTitleKeydown);
    $('detail-alert')?.addEventListener('click', (event) => {
      const dismiss = event.target.closest?.('[data-detail-alert-dismiss]');
      if (dismiss) {
        event.preventDefault();
        event.stopPropagation();
        dismissStatusCardToIdle(dismiss.dataset.detailAlertDismiss || state.activeSession?.id).catch((err) => {
          setControlStatus(err?.message || 'Could not dismiss attention status.', 'error');
        });
        return;
      }
      const reviewRequest = event.target.closest?.('[data-detail-review-request]');
      if (reviewRequest) {
        event.preventDefault();
        event.stopPropagation();
        openApprovalRequestSheet(reviewRequest.dataset.detailReviewRequest || state.activeSession?.id);
        return;
      }
      // The banner's Approve/Deny rows are drawn by the ONE renderer and answer through their
      // own onAnswer (see renderDetailAlert); nothing is delegated here any more.
    });
    $('detail-view')?.addEventListener('click', (event) => {
      const detailDismiss = event.target.closest?.('[data-detail-dismiss]');
      if (detailDismiss) {
        event.preventDefault();
        dismissStatusCardToIdle(detailDismiss.dataset.detailDismiss).catch(() => {});
        return;
      }
      const detailRestore = event.target.closest?.('[data-detail-restore]');
      if (detailRestore) {
        event.preventDefault();
        restoreDismissedStatusCard(detailRestore.dataset.detailRestore).catch(() => {});
        return;
      }
      const activateButton = event.target.closest?.('[data-detail-activate]');
      if (activateButton) {
        event.preventDefault();
        activateDetailSession().catch((err) => {
          setControlStatus(err?.message || 'Could not activate the session.', 'error');
        });
        return;
      }
      const button = event.target.closest?.('[data-detail-resume]');
      if (!button) return;
      event.preventDefault();
      resumeDetailSession().catch((err) => {
        setControlStatus(err?.message || 'Could not resume the session.', 'error');
      });
    });
    $('detail-timeline-toggle')?.addEventListener('click', (ev) => {
      const segment = ev.target?.closest?.('.timeline-layout-segment');
      if (!segment) return;
      setDetailTimelineMode(segment.dataset.timelineMode);   // sets, never flips (equal mode is a no-op)
    });
    $('detail-messages')?.addEventListener('click', handleDetailMessagesClick);
    $('detail-composer').addEventListener('submit', submitDetailReply);
    // Dictation on the phone composer — the same public/js/memda/dictation.js
    // module the desktop chat composer uses, with the phone's api() as the transport
    // (its only server call is POST /api/memda/dictation/refine).
    if (window.MemdaDictation) {
      window.MemdaDictation.attach($('detail-mic-slot'), {
        api: { post: (path, body) => api('/api/memda' + path, { method: 'POST', body }) },
        target: $('detail-input'),
        lang: navigator.language,
      });
    }
    $('workflow-route-cancel')?.addEventListener('click', () => closeWorkflowRouteSheet('cancel'));
    $('workflow-route-normal')?.addEventListener('click', () => closeWorkflowRouteSheet('normal'));
    $('workflow-route-confirm')?.addEventListener('click', () => closeWorkflowRouteSheet('workflow'));
    $('workflow-route-sheet')?.addEventListener('click', (event) => {
      if (event.target?.id === 'workflow-route-sheet') closeWorkflowRouteSheet('cancel');
    });
    $('detail-send').addEventListener('pointerdown', startSendHold);
    $('detail-send').addEventListener('pointerup', cancelSendHold);
    $('detail-send').addEventListener('pointerleave', cancelSendHold);
    $('detail-send').addEventListener('pointercancel', cancelSendHold);
    $('detail-send').addEventListener('touchstart', startSendHold);
    $('detail-send').addEventListener('touchmove', cancelSendHoldOnMove);
    $('detail-send').addEventListener('touchend', cancelSendHold);
    $('detail-send').addEventListener('touchcancel', cancelSendHold);
    $('detail-send').addEventListener('click', handleSendButtonClick);
    $('detail-send').addEventListener('contextmenu', handleSendButtonContextMenu);
    $('detail-send').addEventListener('keydown', handleSendButtonKeydown);
    $('model-picker-close')?.addEventListener('click', closeModelPicker);
    phoneModelSheet?.wireControl();
    $('model-picker-search')?.addEventListener('input', (event) => {
      // window.CtmPhoneModelSheet (loaded before this script) owns the 60 ms debounce timer.
      state.modelPicker.searchDebounce ||= window.CtmPhoneModelSheet?.createModelPickerSearchDebounce((q) => { state.modelPicker.query = q; renderModelPickerSheet(); });
      state.modelPicker.searchDebounce?.schedule(event.target.value);
    });
    $('model-picker-sheet')?.addEventListener('click', (event) => {
      if (event.target?.id === 'model-picker-sheet') {
        closeModelPicker();
        return;
      }
      const choice = event.target.closest?.('[data-model-choice]');
      if (choice) chooseMemdaPhoneModel(choice.dataset.modelChoice);
    });
    $('detail-clear')?.addEventListener('click', () => clearComposerText());
    $('send-prev-prompt-option')?.addEventListener('click', () => sendPromptHistoryToSession('previous'));
    $('send-next-prompt-option')?.addEventListener('click', () => sendPromptHistoryToSession('next'));
    $('prompt-history-prev')?.addEventListener('click', () => applyPromptHistoryNavigation('previous'));
    $('prompt-history-next')?.addEventListener('click', () => applyPromptHistoryNavigation('next'));
    $('prompt-history-edit')?.addEventListener('click', finishPromptHistoryEditing);
    $('prompt-history-close')?.addEventListener('click', closePromptHistoryStrip);
    $('send-model-option')?.addEventListener('click', () => openModelPickerForActiveSession($('detail-input')));
    $('send-queue-builder-option')?.addEventListener('click', openQueueBuilderFromSendMenu);
    $('send-copy-url-option')?.addEventListener('click', copySessionUrlFromMenu);
    $('send-esc-option')?.addEventListener('click', sendEscapeToSession);
    // "Show terminal" opens the card for the active session whatever its screen says — a plain shell's `interactive.active` may be null. The banner's own Open action is the same call.
    $('send-show-terminal-option')?.addEventListener('click', () => { hideSendMenu(); window.CTMPromptCardTriggers?.showTerminal?.(state.activeSession?.id); });
    $('phone-screen-banner-open')?.addEventListener('click', () => window.CTMPromptCardTriggers?.showTerminal?.(state.activeSession?.id));
    $('send-attach-image-option')?.addEventListener('click', () => triggerAttachmentInput('image'));
    $('send-attach-file-option')?.addEventListener('click', () => triggerAttachmentInput('file'));
    $('queue-builder-close')?.addEventListener('click', closeQueueBuilder);
    $('queue-builder-mode')?.addEventListener('click', toggleMobileQueueMode);
    $('queue-builder-clear')?.addEventListener('click', clearSentMobileQueueItems);
    $('queue-builder-send-next')?.addEventListener('click', () => sendMobileQueue({ all: false }));
    $('queue-builder-send-all')?.addEventListener('click', () => sendMobileQueue({ all: true }));
    $('queue-builder-list')?.addEventListener('click', handleQueueBuilderListClick);
    $('queue-builder-list')?.addEventListener('input', handleQueueBuilderListInput);
    $('queue-builder-sheet')?.addEventListener('click', (event) => {
      if (event.target?.id === 'queue-builder-sheet') closeQueueBuilder();
    });
    $('detail-view').addEventListener('wheel', containDetailScrollEvent, { passive: true });
    $('detail-view').addEventListener('touchmove', containDetailScrollEvent, { passive: true });
    $('detail-input').addEventListener('keydown', handleComposerKeydown);
    $('detail-input').addEventListener('beforeinput', handleComposerBeforeInput);
    $('detail-input').addEventListener('paste', handleComposerPaste);
    $('detail-input').addEventListener('input', (event) => {
      normalizeComposerEditor(event.currentTarget);
      CtmPhoneComposerImages.onInput(event, state.composerAttachments, renderComposerAttachments);
      autoSizeComposer();
      clearComposerStatusForTyping(event.currentTarget);
      hideSendMenu();
      if (!state.promptHistory.applying) {
        state.promptHistory.index = -1;
        state.promptHistory.draft = getComposerText(event.currentTarget);
        updatePromptHistoryStrip({ hide: true });
      }
      updateComposerState();
      updateMobileSkillPicker(event.currentTarget);
    });
    $('detail-input').addEventListener('click', (event) => updateMobileSkillPicker(event.currentTarget));
    document.addEventListener('selectionchange', () => CtmPhoneComposerImages.saveCaret($('detail-input')));
    $('detail-input').addEventListener('blur', () => {
      const context = state.skillPicker.context;
      setTimeout(() => {
        if (state.skillPicker.context === context && !document.activeElement?.closest?.('#mobile-skill-picker')) hideMobileSkillPicker();
      }, 80);
    });
    // The MEMDA tab's own composer + message listeners are gone —
    // the shared shell renders that surface now (`public/js/memda/*`). What is
    // left here is the phone-only service-health card that sits above the shell.
    $('memda-content')?.addEventListener('click', (event) => {
      const healthAction = event.target.closest?.('[data-memda-health-action]');
      if (!healthAction) return;
      event.preventDefault();
      handleMemdaHealthAction(
        healthAction.dataset.memdaHealthAction,
        healthAction.dataset.memdaHealthAlertId,
      );
    });
    // The banner's open state is remembered per alert set. `toggle` does not bubble, so it is
    // caught in the CAPTURE phase on the content root; the guard keys on the card id, so a nested
    // group <details> toggling never moves the banner's signature.
    $('memda-content')?.addEventListener('toggle', (event) => {
      if (event.target?.id !== 'memda-health-card') return;
      const module = window.CTMMemdaHealth;
      state.memda.healthBannerOpenSig = event.target.open && module
        ? module.signature(state.memda.health, state.memda.alerts || [])
        : null;
    }, true);
    const mobileSkillPicker = $('mobile-skill-picker'); // Picking a skill must NOT close the keyboard, but a finger DRAG over the list must still scroll it. Cancel the focus-moving pointing default on the CONTAINER (no row takes focus) and NEVER cancel `touchstart`/`touchmove` -- iOS and Chrome both decide native scrolling from those, and cancelling `touchstart` kills finger scrolling of a long skill list. A tap is therefore resolved on `touchend` (cancel it: that suppresses this gesture's compat mouse/click events, so none reaches the node beneath the still-mounted picker); a drag past `SKILL_TAP_SLOP_PX` is a scroll and selects nothing. Platform-reported distances only -- no UA sniffing, no pointerType branching.
    if (mobileSkillPicker) {
      const SKILL_TAP_SLOP_PX = 10;
      let tapStart = null;
      const keepComposerFocus = (event) => { event.preventDefault(); };
      const selectRow = (event) => { const item = event.target?.closest?.('[data-skill-index]'); if (!item) return; event.preventDefault(); selectMobileSkillItem(Number(item.dataset.skillIndex), item); };
      const onTouchStart = (event) => { const touch = event.touches[0]; const row = event.target?.closest?.('[data-skill-index]'); tapStart = touch && row ? { x: touch.clientX, y: touch.clientY, row } : null; };
      const onTouchMove = (event) => { const touch = event.touches[0]; if (tapStart && touch && Math.hypot(touch.clientX - tapStart.x, touch.clientY - tapStart.y) > SKILL_TAP_SLOP_PX) tapStart.row = null; };
      const onTouchEnd = (event) => { const start = tapStart; tapStart = null; if (!start?.row) return; const touch = event.changedTouches[0]; const landed = touch ? document.elementFromPoint(touch.clientX, touch.clientY) : null; if (!landed || !start.row.contains(landed)) return; event.preventDefault(); selectMobileSkillItem(Number(start.row.dataset.skillIndex), start.row); };
      for (const type of ['pointerdown', 'mousedown']) mobileSkillPicker.addEventListener(type, keepComposerFocus, { passive: false });
      mobileSkillPicker.addEventListener('touchstart', onTouchStart, { passive: true });
      mobileSkillPicker.addEventListener('touchmove', onTouchMove, { passive: true });
      mobileSkillPicker.addEventListener('touchend', onTouchEnd, { passive: false });
      mobileSkillPicker.addEventListener('click', selectRow);
    }
    $('composer-attachments')?.addEventListener('click', (event) => {
      const remove = event.target.closest('[data-attachment-remove]');
      if (remove) removeComposerAttachment(remove.dataset.attachmentRemove);
      const retry = event.target.closest('[data-attachment-retry]');
      if (retry) void retryMobileAttachment(retry.dataset.attachmentRetry);
    });
    $('detail-image-input')?.addEventListener('change', (event) => {
      const files = event.currentTarget.files;
      attachMobileFiles(files, 'image', CtmPhoneComposerImages.insertAtCaret($('detail-input'), files ? files.length : 0)).finally(() => { event.currentTarget.value = ''; });
    });
    $('detail-file-input')?.addEventListener('change', (event) => {
      attachMobileFiles(event.currentTarget.files, 'file').finally(() => { event.currentTarget.value = ''; });
    });
    document.addEventListener('pointerdown', (event) => {
      if (!shouldKeepSendMenuOpen(event.target)) hideSendMenu();
    });
    window.CTMSessionChrome?.installNoticeDismiss?.(document); // One delegated × listener for every phone warning
    document.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') {
        hideSendMenu();
        closeQueueBuilder();
        closeModelPicker();
        closeWorktreeFinishSheet();
        closeWorkflowRouteSheet('cancel');
      }
    });
    $('worktree-finish-cancel')?.addEventListener('click', closeWorktreeFinishSheet);
    $('worktree-finish-confirm')?.addEventListener('click', confirmWorktreeFinish);
    $('worktree-finish-session-select')?.addEventListener('change', (event) => {
      setWorktreeFinishSession(event.target.value);
    });
    $('worktree-finish-sheet')?.addEventListener('click', (event) => {
      const action = event.target?.closest?.('[data-worktree-finish-action]');
      if (action) {
        event.preventDefault();
        setWorktreeFinishAction(action.dataset.worktreeFinishAction);
        return;
      }
      if (event.target?.id === 'worktree-finish-sheet') closeWorktreeFinishSheet();
    });
    $('new-session-btn').addEventListener('click', openNewSessionSheet);
    $('new-session-cancel').addEventListener('click', () => { $('new-session-sheet').hidden = true; });
    $('new-session-form').addEventListener('submit', createSession);
    $('new-session-machine')?.addEventListener('change', () => { onPhoneMachineChange().catch(() => { /* expected: onPhoneMachineChange reports its own failures in the hint */ }); });
    bindPhoneMachineSearchSheet();
    $('status-content')?.addEventListener('click', (event) => {
      if (event.target.closest('[data-private-scope-retry]')) { const reachLease = mobilePrivateLease; globalThis.CTMReachabilityNotice.runReachabilityRetry({ state, render, retry: retryPrivateStatePreparation, refresh: () => { if (privateLeaseCurrent(reachLease)) refreshPhoneHealth({ force: true }).catch(() => {}); } }).catch(window.ClientErrors.tail('mobile:reachability-retry')); return; } // An explicit re-check ignores the TTL, paints Checking… first and always repaints the outcome (reachability-notice.js owns that sequence — it runs retry() then refresh()). The forced read rides only while the lease the tap started on is still attached; when the retry re-prepares, retireMobilePrivateLease already reset state.phoneHealth and initializePrivateConsumers' own lease-change read IS that forced read, so the tap still costs exactly ONE health read and no read is fired against a lease about to be retired
      handleStatusSummaryClick(event);
    });
    $('home-search-input')?.addEventListener('input', (event) => setHomeSearchQuery(event.target.value));
    $('home-search-input')?.addEventListener('keydown', handleHomeSearchKeydown);
    $('home-search-clear')?.addEventListener('click', clearHomeSearch);
    $('search-input')?.addEventListener('input', (event) => {
      setSearchQuery(event.target.value);
    });
    $('search-input')?.addEventListener('keydown', handleSearchKeydown);
    $('search-clear')?.addEventListener('click', clearSearch);
    $('search-suggestions')?.addEventListener('click', (event) => {
      const chip = event.target.closest('[data-search-suggestion]');
      if (!chip) return;
      applySearchSuggestion(chip.dataset.searchSuggestion || '');
    });
    window.addEventListener('hashchange', handleDeepLink);
    installOverlayNav();
    window.addEventListener('resize', () => {
      updateMobileViewportInset();
      syncDetailLayoutMode();
      // Re-derive the composer height on every resize, so a composer grown in
      // portrait does not keep its portrait height after a rotation.
      autoSizeComposer();
    });
    try {
      const detailSplitMedia = window.matchMedia && window.matchMedia(DETAIL_SPLIT_QUERY);
      if (detailSplitMedia?.addEventListener) detailSplitMedia.addEventListener('change', syncDetailLayoutMode);
      else detailSplitMedia?.addListener?.(syncDetailLayoutMode);
    } catch { /* expected: matchMedia capability probe may be unavailable */ }
    window.visualViewport?.addEventListener?.('resize', updateMobileViewportInset);
    window.visualViewport?.addEventListener?.('scroll', updateMobileViewportInset);
    window.addEventListener('online', () => {
      recoverMobileConnection('online').finally(() => scheduleRemoteOutboxDrain(0));
    });
    window.addEventListener('offline', () => {
      clearWsReconnectTimer();
      setConnection('offline');
      updateRemoteOutboxStatus();
    });
    window.addEventListener('focus', () => recoverMobileConnection('focus').finally(() => scheduleRemoteOutboxDrain(0)));
    window.addEventListener('pageshow', (event) => { if (event?.persisted) { state.detail.verified = false; revalidateActiveTranscript('pageshow-persisted'); } if (isForeground()) ageTicker.start(); recoverMobileConnection('pageshow', { persisted: !!event?.persisted }).finally(() => scheduleRemoteOutboxDrain(0)); }); // A bfcache restore (persisted) is a RETURN — the frozen DOM is re-checked at once. A bfcache restore is not guaranteed to have fired a hidden visibilitychange first, so drop `verified` here too; a plain pageshow keeps today's recovery exactly as it was. `persisted` rides the return receipt. pageshow arms the shared row-age ticker too (idempotent; same reason — no visibilitychange on a bfcache restore), guarded to foreground so hidden = stopped holds.
    // A hidden phone must stop the terminal
    // stream (parity with desktop visibility) — no tail/stream traffic while hidden.
    document.addEventListener('visibilitychange', () => {
      if (!isForeground()) { state.detail.verified = false; state.hiddenSince = Date.now(); returnReceipt.cancel(); phonePresence.handleHidden(); return; } // Time spent hidden is exactly when the transcript falls behind, so hiding drops the verification — the next visible transition re-checks (handleVisible revalidates through its deps). `hiddenSince` is the return receipt's hidden duration. `returnReceipt.cancel()` drops a pending (e.g. boot-pageshow, gated not_ready) receipt so its 30 s sender cannot POST /api/phone/return-receipt — and its /api/auth/identity verify-before — while the phone is hidden.
      phonePresence.handleVisible();
    });
    phonePresence.installInteractionTracking();
    if ('serviceWorker' in navigator) {
      navigator.serviceWorker.addEventListener('message', (event) => {
        if (event?.data?.type === 'CTM_DRAIN_REMOTE_OUTBOX') scheduleRemoteOutboxDrain(0);
        // The SW caught a plain 429 navigation (the dev-tunnels edge replaced
        // the app shell with its own block page) — same block-apply path as a 429
        // seen by api()/fetchWsTicket().
        if (event?.data?.type === 'CTM_EDGE_BLOCKED') {
          applyEdgeBlock({
            blocked_until_ms: Number(event.data.blocked_until_ms) || 0,
            kind: event.data.kind,
          });
        }
      });
    }
  }

  function handleDeepLink() {
    const rawHash = location.hash || '';
    if (rawHash.startsWith('#review&')) {
      const params = new URLSearchParams(rawHash.slice('#review&'.length));
      if (params.get('type') === 'doc') {
        openMobileDocumentReview(params.get('path') || '', params.get('line') || 1, {
          cwd: params.get('cwd') || '',
          sessionId: params.get('session') || '', machine: params.get('machine') || undefined,
        }).catch(() => {});
        return;
      }
    }
    let hash = rawHash;
    try { hash = decodeURIComponent(hash); } catch { hash = ''; }
    const agent = hash.match(/^#agent\/(.+)$/);
    if (agent) {
      openDetail(agent[1]);
      return;
    }
    const tab = hash.match(/^#(status|agents|memda|search|more)$/);
    if (tab) {
      openPrimaryTab(tab[1], { replaceHash: false });
      return;
    }
    if (hash.startsWith('#memda/')) setTab('memda'); if (hash === '#desktop-pairing') { openPrimaryTab('status', { replaceHash: false }); globalThis.CTMDesktopPairingCard?.focusDesktopPairingCard?.(); } // The push deep link `/m/#desktop-pairing` opens the phone's browser-pairing card (appended to an existing line: public/m/app.js is line-frozen, net 0)
  }

  // ── The boot-failure seam ───────────────────────────────────────────────────
  // THE seam: `prepareMobilePrivateState`'s failure branch, with init() below as the second call site. The
  // first API call of a boot is `prepareMobilePrivateState`'s private
  // scope read (public/js/private-state-scope.js runPreparation: GET /api/auth/me, GET
  // /api/instance/manifest, GET /api/auth/me again). When that read does not reach this origin, the
  // runtime records it in the snapshot as `httpStatus`: 0 for a rejected fetch / aborted body (the
  // transport outage case) and the HTTP status when a response did arrive — so a 5xx from the
  // relay/tunnel is the same "the box behind this origin is not answering" case, while a 4xx means
  // this origin IS answering and the phone must not navigate away from it.
  function phoneBootOriginUnreachable() {
    const snapshot = mobilePrivateStateRuntime?.snapshot?.() || null;
    const status = Number(snapshot?.httpStatus);
    if (status === 0) return true;
    return Number.isFinite(status) && status >= 500;
  }

  // The phone's own identity for the failover payloads: the dial-cache row for THIS origin (written by
  // the last successful /api/machines load), falling back to the origin itself. The cache holds the
  // five roster fields and no credential, so this is never a secret.
  function phoneSelfOriginRow() { if (window.CTMPhoneSelfOriginRow !== phoneSelfOriginRow) window.CTMPhoneSelfOriginRow = phoneSelfOriginRow; // Published so public/m/more.js names the serving machine through THIS one chain (the More tab renders after boot; app.js itself is line-frozen)
    const origin = String(window.location?.origin || '').replace(/\/+$/, '');
    const rows = window.CtmPoolFailover?.readPoolOrigins?.() || [];
    const mine = (Array.isArray(rows) ? rows : []).find((row) => String(row?.origin || '').replace(/\/+$/, '') === origin);
    return { instanceId: String(mine?.instanceId || ''), displayName: String(mine?.displayName || ''), origin };
  }

  // Fire-and-forget: boot continues rendering the local shell whatever this decides. It navigates
  // only when another pool member answers (public/m/pool-failover.js), and asks first when this phone
  // still holds unsent outbox items — the outbox is per origin and would otherwise be stranded.
  function attemptPhonePoolFailover() {
    const failover = window.CtmPoolFailover;
    if (!failover?.failoverOnBootFailure) return null;
    // Offline means no member can answer: probing would burn four seconds per member to prove nothing.
    if (typeof navigator !== 'undefined' && navigator.onLine === false) return null;
    if (!phoneBootOriginUnreachable()) return null;
    if (state.poolFailoverAttempted) return null; state.poolFailoverAttempted = true; // boot-scoped — the pool is probed at most ONCE per page (a boot failure, never every preparation-ladder rung)
    return failover.failoverOnBootFailure({
      // The leased outbox is not readable yet, so this is the content-free presence marker app.js keeps
      // in plain localStorage; the in-memory length is ORed in so the prompt can never under-report.
      hasUnsentOutbox: !!failover.readOutboxPendingMarker?.(phonePlainStorage()) || state.remoteOutbox.length > 0,
      selfInstanceId: phoneSelfOriginRow().instanceId,
      renderList: (html) => { mountPhonePoolOriginsList(html); },
    }).catch(() => null); // HANDLE: a failover that cannot even probe leaves the user on the boot screen
  }

  // The "no member answered" roster belongs INSIDE the blocked card — #pool-from-banner is an in-flow host outside the fixed .app-main (it paints under the status text) and serves only the ?poolFrom= arrival banner — so the roster is stored in state and the card repaints with it (markup unchanged, public/m/pool-failover.js).
  function mountPhonePoolOriginsList(html) {
    state.poolFailoverHtml = String(html || '');
    if (!mobilePrivateReady) render();
    return $('status-body')?.querySelector('[data-phone-blocked-roster]') || null;
  }

  // Arriving here with ?poolFrom=<id> means another member handed this phone over. Both names
  // come from the stored roster; every string is escaped inside the module.
  function showPhonePoolFromBanner() {
    const failover = window.CtmPoolFailover;
    if (!failover?.showPoolFromBanner) return null;
    const self = phoneSelfOriginRow();
    return failover.showPoolFromBanner({ self, selfInstanceId: self.instanceId });
  }

  async function init() {
    const operation = {};
    mobilePrivatePreparationOperation = operation; mobilePrivatePreparationInFlight = true;
    loadThemePreference();
    updateMobileViewportInset();
    syncDetailLayoutMode();
    configureComposerInput();
    bindEvents();
    window.CTMMobilePrincipalAccess?.configure?.({ onAuthRequired: mobileOwnerAuthRequired, onRetryableFailure: mobileOwnerRetryableFailure, onPreparationFailure: handleMobileAuthError, getIdentityCache: () => identityCache });
    let principalReady = true, principalResult = null, lease = null;
    try {
      principalResult = await window.CTMMobilePrincipalAccess?.prepare?.();
      if (mobilePrivatePreparationOperation !== operation) return;
      operation.principalAuth = principalResult?.auth || null;
      state.auth = principalResult?.auth || null;
    } catch { if (mobilePrivatePreparationOperation !== operation) return; principalReady = false; }
    if (principalReady) {
      try { lease = await prepareMobilePrivateState(operation); } catch { if (mobilePrivatePreparationOperation !== operation) return; lease = null; }
    }
    if (mobilePrivatePreparationOperation !== operation) return; mobilePrivatePreparationInFlight = false; // a superseded init() leaves the flag to the operation that replaced it (its own settle clears it); an init() that still owns the pointer has finished preparing either way
    if (lease) {
      initializePrivateConsumers(lease);
    } else {
      state.sessions = [];
      state.sessionsLoaded = true;
      if (!preparationRetry.isPending()) setConnection('offline', phoneBlockedVerdict().chip); // The chip is the classifier's verdict, never a fixed "paused"/"Sign in"
      render();
      // The boot API call did not reach this origin. attemptPhonePoolFailover() itself
      // probes only an unreachable origin and only once per page, so this call is a no-op when the boot
      // failure already probed from prepareMobilePrivateState(); a pending retry does NOT mean the origin
      // answered (a 5xx identity read arms one too), which is why the reachability verdict — not the gate —
      // decides. Nothing here blocks the local shell: the switch is a navigation.
      if (!preparationRetry.isPending()) attemptPhonePoolFailover();
    }
    // If we arrived on a ?poolFrom=<id> hand-over, say who handed us over — over the shell, on
    // every tab, whether or not the private lease came up.
    showPhonePoolFromBanner();
    if ('serviceWorker' in navigator && !window.__CTM_MOBILE_TEST_DISABLE_SW) {
      registerMobileServiceWorker().catch(() => {});
    }
  }

  if (window.__CTM_MOBILE_TEST_DISABLE_SW || /^(localhost|127\.0\.0\.1)$/.test(window.location?.hostname || '')) {
    window.__CTM_MOBILE_TEST__ = {
      privateStateSnapshot: () => ({ ready: mobilePrivateReady, status: mobilePrivateStateRuntime?.snapshot?.() || null, projects: state.projects.slice() }), writeScopedPrivateValue: (name, value) => { const captured = capturedPrivateStorage(); if (!captured) return false; captured.storage.setItem(name, value); return privateLeaseCurrent(captured.lease); },
      readScopedPrivateValue: (name) => { const captured = capturedPrivateStorage(); return captured ? captured.storage.getItem(name) : null; }, privateDatabaseName: (name) => privateLeaseCurrent() ? mobilePrivateStateRuntime.databaseName(name, mobilePrivateLease) : '',
      retryPrivateStatePreparation, invalidatePrivateState: () => invalidateMobilePrivateState(), startupPushContinuationCount: () => mobileStartupPushContinuations, refresh, loadProjects, cacheTimelineImageForTest: (src) => ensureTimelineThumbnailCacheEntry(src)?.promise || Promise.resolve(null),
      loadMemdaPhoneModelsForTest: (force = false) => loadMemdaPhoneModels(force, state.modelPicker.view),
      findSkillTriggerInText,
      applySkillCompletionToText,
      normalizeMobileSkillItems,
      approvalBannerLines,
      getComposerText: () => getComposerText(),
      setComposerStatus,
      setAttachmentComposerStatus,
      clearComposerStatusForTyping,
      staleFreeTextChoiceForTest: () => { const pending = state.detail.freeTextAnswer; if (pending) state.detail.freeTextAnswer = { ...pending, fingerprint: `${pending.fingerprint}:stale` }; },
      composerStatusSnapshot: (input = null) => {
        const status = composerElement('status', input);
        return {
          text: status?.textContent || '',
          className: status?.className || '',
          source: status?.dataset?.statusSource || '',
        };
      },
      recoverMobileConnection,
      handleServerHello,
      requestInstalledUpdateReload,
      isMobileReloadUnsafe,
      api,
      sendWs,
      sendRemoteMessage,
      refreshRemoteStatus,
      wsReadySnapshot: () => state.wsReady,
      confirmWorktreeFinish,
      mutateWorktreeFinishTargetForTest: (fields) => {
        if (!privateLeaseCurrent(mobilePrivateLease) || !state.worktreeFinish.target || !fields || typeof fields !== 'object') return false;
        Object.assign(state.worktreeFinish.target, fields);
        return true;
      },
      handleWsMessage: (msg) => onWsMessage({ data: JSON.stringify(msg) }),
      // Reconnect/backoff + edge-block observability for specs.
      wsReconnectDelayMs: (attempt, baseMs) => wsReconnectDelayMs(attempt, baseMs),
      wsReconnectState: () => ({
        attempt: state.wsReconnectAttempt,
        blockedUntil: state.edgeBlockedUntil,
        blocked: isEdgeBlockedNow(),
        blockKind: state.edgeBlockKind,
        wsOpenedAt: state.wsOpenedAt,
        reconnectLog: state.wsReconnectLog.slice(),
      }),
      applyEdgeBlockFromHeaders: (get) => applyEdgeBlockFromHeaders(get),
      clearEdgeBlock: clearEdgeBlock,
      openDetail,
      openPrimaryTab,
      bindPhoneHealthActions, enableNotifications, disableNotifications, savePushSettings, registerPasskeyForOrigin,
      applyStandupSnapshot,
      principalSnapshot: () => {
        const principal = window.CTMMobilePrincipalAccess, access = principal?.getAccess?.();
        return { auth: { source: state.auth?.source || '', deviceId: state.auth?.deviceId || '', ownerSessionId: state.auth?.ownerSessionId || '', ownerGeneration: state.auth?.ownerGeneration ?? null },
          principalKind: principal?.getPrincipalKind?.() || '', ownerActive: principal?.isOwnerActive?.() === true,
          mutationBlocked: principal?.isMutationBlocked?.() === true, accessKind: access?.getPrincipalKind?.() || '',
          accessOwnerActive: access?.isOwnerActive?.() === true, accessMutationBlocked: access?.isMutationBlocked?.() === true };
      },
      remoteOutboxSnapshot: () => ({
        count: state.remoteOutbox.length,
        entries: state.remoteOutbox.map((entry) => ({ ...entry, command: entry.command })),
        indexedDbLoaded: !!state.remoteOutboxStorage.indexedDbLoaded,
        indexedDbAvailable: state.remoteOutboxStorage.indexedDbAvailable,
        lastPersistError: state.remoteOutboxStorage.lastPersistError || '',
      }),
      drainRemoteOutbox,
      enqueueRemoteAction,
      openReview, // The review flow's only phone entry today is More → Review; the cross-box spec drives the same function with an explicit sessionId.
      timelineThumbnailCacheSnapshot,
      sessionSnapshot: () => state.sessions.map((item) => ({
        id: item.id,
        bucket: item.bucket,
        status: item.status,
        goal: item.goal,
        actionKind: item.actionKind,
      })),
      promptHistorySnapshot: () => ({
        sessionId: state.promptHistory.sessionId,
        loaded: state.promptHistory.loaded,
        loading: state.promptHistory.loading,
        requestSeq: state.promptHistory.requestSeq,
        prompts: state.promptHistory.prompts.map((item) => ({ ...item })),
      }),
      skillPickerSnapshot: () => ({
        visible: state.skillPicker.visible,
        requestSeq: state.skillPicker.requestSeq,
        inputId: state.skillPicker.inputId,
        inputIsConnected: state.skillPicker.input?.isConnected === true,
        sessionId: state.skillPicker.sessionId,
        agent: state.skillPicker.agent,
        cwd: state.skillPicker.cwd,
        text: state.skillPicker.text,
        trigger: state.skillPicker.triggerInfo ? { ...state.skillPicker.triggerInfo } : null,
        items: (state.skillPicker.items || []).map((item) => item.name),
        itemElementCount: state.skillPicker.itemElements?.length || 0,
        itemsContext: state.skillPicker.itemsContext ? { ...state.skillPicker.itemsContext } : null,
      }),
      selectMobileSkillItemForTest: (index, control) => selectMobileSkillItem(index, control),
      // The machine surfaces, so the phone spec can assert the same
      // contract the desktop spec does — zero machines renders nothing, the create payload carries
      // `machine`, and a remote row carries the chip.
      loadMachines,
      openNewSessionSheet,
      createSession,
      machineOptionsHtml: (machines, now) => phoneMachineOptionsHtml(machines, now),
      machinePickerMode: (machines) => phoneMachinePickerMode(machines),
      machineSearchSheetHtml: (machines, query, selectedId, now) => window.CtmPhoneMachines?.sheetListHtml?.(machines, query, selectedId, now) || '',
      // The Machines page itself now lives in public/m/machines.js (its presenters are exported
      // there); this renders the page's list for a given registry, so the phone spec can still assert
      // the card contract from the app realm without reaching into the module.
      machinesCardHtml: (machines) => {
        const surface = phoneMachines();
        if (!surface) return '';
        if (Array.isArray(machines)) surface.state.machines = machines.map((machine) => ({ ...machine }));
        return surface.listHtml();
      },
      machineState: () => state.machines.map((machine) => ({ ...machine })),
      sessionRowHtml: (card) => sessionRow(card),
      // The same-repo lookup is the shared machineSameRepoPath; this seam keeps the spec's positional signature.
      sameRepoProject: (localProjects, localCwd, boxRows) => machineSameRepoPath(String((Array.isArray(localProjects) ? localProjects : []).find((project) => project && (project.path || project.cwd) === localCwd)?.gitRemoteKey || ''), boxRows),
      machineChipHtml: (card) => phoneMachineChip(card),
    };
  }

  document.addEventListener('DOMContentLoaded', init);
})();

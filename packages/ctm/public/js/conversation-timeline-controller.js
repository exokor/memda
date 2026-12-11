(function (root, factory) {
  const timelineStore = root?.CTMConversationTimeline
    || (typeof module === 'object' && module.exports ? require('./conversation-timeline-store') : null);
  const windowSelector = root?.CTMConversationWindowSelector
    || (typeof module === 'object' && module.exports ? require('./conversation-window-selector') : null);
  const loadingState = root?.CTMConversationLoading
    || (typeof module === 'object' && module.exports ? require('./conversation-loading-state') : null);
  const api = factory(root || globalThis, timelineStore, windowSelector, loadingState);
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.CTMConversationTimelineController = api;
})(typeof window !== 'undefined' ? window : globalThis, function (
  root,
  timelineStore,
  windowSelector,
  loadingState,
) {
  'use strict';

  let nextInstanceId = 0;

  function createConversationTimelineController(options = {}) {
    const sessionId = String(options.sessionId || '').trim();
    const instanceId = Number(options.instanceId) || ++nextInstanceId;
    const fetchPage = typeof options.fetchPage === 'function' ? options.fetchPage : null;
    const render = typeof options.render === 'function' ? options.render : () => {};
    const onDispose = typeof options.onDispose === 'function' ? options.onDispose : null;
    const onLifecycle = typeof options.onLifecycle === 'function' ? options.onLifecycle : null;
    const store = options.store || timelineStore.createConversationTimeline(sessionId, options.storeOptions);
    const loading = loadingState.createConversationLoadingMachine({
      now: options.now,
      setTimer: options.setTimer,
      clearTimer: options.clearTimer,
      syncedDurationMs: options.syncedDurationMs,
      onTransition: options.onLoadingState,
    });
    const requests = new Map();
    let lifecycle = 'created';
    let surface = null;
    let sequence = 0;
    let renderRevision = 0;
    let coordinator = options.coordinator || null;
    let anchor = { messageId: null, turnId: null, pixelOffset: 0, followTail: true };
    let projectedRecordsLastRender = 0;
    let generationResetCount = 0;
    let rangeInvalidationCount = 0;
    let hiddenRetryFireCount = 0;
    let anchorFallbackCount = 0;
    let refreshDebt = null;
    let refreshTimer = null;
    let newerActivityCount = 0;
    const anchorRestoreByOutcome = new Map();
    const projectionCompletions = new Map();
    const setTimer = typeof options.setTimer === 'function'
      ? options.setTimer
      : (root.setTimeout?.bind(root) || globalThis.setTimeout?.bind(globalThis));
    const clearTimer = typeof options.clearTimer === 'function'
      ? options.clearTimer
      : (root.clearTimeout?.bind(root) || globalThis.clearTimeout?.bind(globalThis));

    function assertMutable() {
      if (lifecycle === 'disposed') throw new Error('conversation timeline controller is disposed');
    }

    function abortRequests() {
      for (const state of requests.values()) state.controller?.abort?.();
      requests.clear();
    }

    function clearRefreshTimer() {
      if (refreshTimer != null) clearTimer?.(refreshTimer);
      refreshTimer = null;
    }

    function armRefreshDebt() {
      clearRefreshTimer();
      if (!refreshDebt || lifecycle !== 'active' || !setTimer) return;
      const delay = Math.max(0, Number(refreshDebt.retryAfterMs) || 0);
      const scheduled = setTimer(() => {
        if (refreshTimer !== scheduled) return;
        refreshTimer = null;
        if (lifecycle !== 'active') {
          hiddenRetryFireCount += 1;
          return;
        }
        const debt = refreshDebt;
        refreshDebt = null;
        options.onRefreshDebt?.(debt, api);
      }, delay);
      refreshTimer = scheduled;
    }

    function scheduleRefresh(nextDebt = {}) {
      assertMutable();
      refreshDebt = { ...nextDebt };
      armRefreshDebt();
      return { ...refreshDebt };
    }

    function incrementMetric(map, keyValue) {
      const key = String(keyValue || 'unknown').trim() || 'unknown';
      map.set(key, Number(map.get(key) || 0) + 1);
    }

    function cancelRefresh() {
      clearRefreshTimer();
      refreshDebt = null;
    }

    function publishWindow(nextAnchor = anchor, reason = 'explicit', metadata = {}) {
      if (lifecycle !== 'active') return null;
      renderRevision += 1;
      const anchorTurnId = nextAnchor.turnId
        || (nextAnchor.messageId ? store.turnIdForKey(nextAnchor.messageId) : null);
      const window = windowSelector.selectConversationWindow(store, {
        ...nextAnchor,
        anchorTurnId,
        revision: renderRevision,
        maxTurns: options.maxTurns,
      });
      projectedRecordsLastRender = window.turns.length;
      anchor = {
        ...nextAnchor,
        ...window.anchor,
      };
      const completion = Promise.resolve(render(window, {
        controller: api,
        surface,
        reason,
        ...metadata,
      })).then(result => result ?? { committed: true, revision: window.revision });
      projectionCompletions.set(window.revision, completion);
      while (projectionCompletions.size > 64) {
        projectionCompletions.delete(projectionCompletions.keys().next().value);
      }
      return window;
    }

    // Older-history lane: whether there is more history above the resident window is
    // ONLY the last server verdict for that edge (store.hasOlder()), and the cursor to resume
    // from is the oldest resident durable turn's own edge. No residual cursor, no gap object.
    function hasOlder() {
      return store.hasOlder();
    }

    function hasNewer() {
      return store.hasNewer();
    }

    function atBeginning() {
      return store.atBeginning();
    }

    function oldestCursor() {
      return store.oldestCursor();
    }

    function newestCursor() {
      return store.newestCursor();
    }

    function oldestOrdinal() {
      return store.oldestOrdinal();
    }

    function waitForProjection(revision) {
      const completion = projectionCompletions.get(Number(revision));
      return completion || Promise.resolve({ committed: false, reason: 'projection-not-found', revision });
    }

    // When a remembered anchor turn is no longer resident there is nothing to replay: the
    // older-history lane owns re-reading older history. Show the latest turns.
    function fallBackToLatest() {
      anchorFallbackCount += 1;
      incrementMetric(anchorRestoreByOutcome, 'fallback');
      anchor = { messageId: null, turnId: null, pixelOffset: 0, followTail: true };
      transitionLoading({
        state: 'idle',
        message: 'Your earlier place is no longer available. Showing latest.',
        blocking: false,
        action: '',
        severity: 'status',
      });
      return publishWindow(anchor, 'anchor-fallback');
    }

    function activate(nextSurface) {
      assertMutable();
      surface = nextSurface || surface || {};
      lifecycle = 'active';
      loading.resume();
      onLifecycle?.('active', api);
      return publishWindow(anchor, 'activate');
    }

    function suspend() {
      if (lifecycle === 'disposed') return;
      abortRequests();
      loading.suspend();
      clearRefreshTimer();
      coordinator?.setVisible?.(false);
      lifecycle = 'suspended';
      // The history lanes stop their retry ladders while the surface is hidden.
      onLifecycle?.('suspended', api);
    }

    function resume(nextSurface) {
      assertMutable();
      surface = nextSurface || surface || {};
      lifecycle = 'active';
      loading.resume();
      coordinator?.setVisible?.(true);
      armRefreshDebt();
      onLifecycle?.('active', api);
      if (anchor.messageId && !anchor.followTail && !store.turnIdForKey(anchor.messageId)) {
        return fallBackToLatest();
      }
      return publishWindow(anchor, 'resume');
    }

    // A contract-v4 page (normalized by the fetcher into { turns, generation, hasOlder, olderCursor,
    // hasNewer, newerCursor, turnCount, status, ... }). Pages merge as WHOLE turns; the edge
    // verdicts are the server's, never inferred from page size.
    function deliverPage(page, token = {}) {
      assertMutable();
      const sourcePage = page?.sourcePage || page;
      if (token.sequence != null) {
        const state = requests.get(token.lane);
        if (!state || state.sequence !== token.sequence || state.controller.signal.aborted) {
          return { accepted: false, changed: false, reason: 'stale-request' };
        }
      }
      if (page?.status === 'range-invalidated') {
        rangeInvalidationCount += 1;
        return { accepted: false, changed: false, reason: 'range-invalidated', retryable: false,
          reprimeAround: page.reprimeAround, page, sourcePage };
      }
      if (page?.transient) {
        return { accepted: false, changed: false, reason: 'transient', retryAfterMs: page.retryAfterMs,
          page, sourcePage };
      }
      const direction = String(token.requestContext?.direction || 'prime');
      // A tail re-read (prime) never replaces a window the reader has detached from the tail.
      // `force` (the "Latest" affordance) is the reader asking to go back to it.
      const detached = direction === 'prime' && token.requestContext?.force !== true
        && (store.hasNewer() || anchor.followTail === false);
      const result = store.mergeTurns(page.turns, {
        direction,
        detached,
        // `edge` = the resident edge cursor this request was issued from (it must still be the edge).
        requestedCursor: (direction === 'older' || direction === 'newer') ? token.requestContext?.edge : undefined,
        generation: page.generation,
        hasOlder: page.hasOlder,
        hasNewer: page.hasNewer,
        turnCount: page.turnCount,
        olderCursor: page.olderCursor,
        newerCursor: page.newerCursor,
        anchorTurnId: anchor.turnId || null,
      });
      if (result.rejected) {
        return { accepted: false, changed: false, reason: result.rejected, retryable: false, page, sourcePage,
          anchorTurnId: currentAnchorTurnId() || newestResidentTurnId() };
      }
      // A generation reset of an `around=` page keeps the reader's place (the jump / re-prime set the anchor).
      if (result.reset && !(direction === 'around' && anchor.followTail === false)) {
        generationResetCount += 1;
        anchor = { messageId: null, turnId: null, pixelOffset: 0, followTail: true };
      } else if (result.reset) {
        generationResetCount += 1;
      }
      if (result.detached) {
        options.onNewerAvailable?.({ source: 'page', turnCount: page.turnCount }, api);
        return { accepted: true, changed: false, changedTurnIds: [], detached: true, newerAvailable: true,
          renderWindow: null, page, sourcePage };
      }
      const changedTurnIds = result.changed;
      if (!store.hasNewer()) newerActivityCount = 0;
      const renderWindow = lifecycle === 'active'
        ? publishWindow(anchor, 'page', { requestContext: token.requestContext || {} })
        : null;
      return { accepted: true, changed: changedTurnIds.length > 0, changedTurnIds, renderWindow, page, sourcePage };
    }

    // A live row: folded into the store by turnId, then the changed turn is
    // re-projected. `row` = { turnId, stableKey, kind, provenance, text, positionKey, createdAtMs }.
    function deliverLive(row, requestContext = {}) {
      assertMutable();
      // A window detached from the tail (the newest turns are not resident) takes no live rows:
      // folding one would put a live answer inside the last RESIDENT (old) turn, or mint a card with a
      // hole before it. The row is counted as newer activity; the newer lane / a tail read delivers it.
      if (store.hasNewer()) {
        newerActivityCount += 1;
        options.onUnseenNew?.({ turnId: row?.turnId || null, deferred: true }, api);
        options.onNewerAvailable?.({ source: 'live' }, api);
        return { accepted: true, changed: false, changedTurnIds: [], deferred: true, renderWindow: null };
      }
      const result = store.mergeLiveRow(row, { anchorTurnId: currentAnchorTurnId() });
      let renderWindow = null;
      if (result.changed && lifecycle === 'active') {
        renderWindow = publishWindow(anchor, 'live', { changedTurnIds: result.changedTurnIds, requestContext });
        if (!anchor.followTail) options.onUnseenNew?.(result, api);
      }
      return { accepted: true, ...result, renderWindow };
    }

    // The turn to fall back on when the reader's anchor names none (the DOM had no anchor row).
    function newestResidentTurnId() {
      const durable = store.turnWindow().filter(item => item && !item.provisional);
      return durable.length ? durable[durable.length - 1].turnId : null;
    }

    function currentAnchorTurnId() {
      return anchor.turnId || (anchor.messageId && !anchor.followTail ? store.turnIdForKey(anchor.messageId) : null) || null;
    }

    // An `around=` jump replaces the window: every other in-flight request was issued against the
    // old one and must not land beside it.
    function abortLanes(exceptPrefix = '') {
      for (const [lane, state] of Array.from(requests.entries())) {
        if (exceptPrefix && lane.startsWith(exceptPrefix)) continue;
        // A tail read (prime / catch-up) is harmless to a jump (the anchor is already detached,
        // so it declines to replace the window) and aborting it would surface as a fetch failure.
        if (lane === 'latest') continue;
        state.controller?.abort?.();
        requests.delete(lane);
      }
    }

    function requestPage(laneValue, requestOptions = {}) {
      assertMutable();
      // No fetch while the surface is hidden/suspended (a lane retry timer that fires late).
      if (lifecycle !== 'active') return Promise.resolve({ accepted: false, changed: false, reason: 'aborted' });
      if (!fetchPage) return Promise.reject(new Error('conversation page fetcher is not configured'));
      const lane = String(laneValue || 'latest');
      const current = requests.get(lane);
      if (current?.status === 'fetching' && !requestOptions.replace) return current.promise;
      if (current?.status === 'fetching') current.controller.abort();
      const controller = new AbortController();
      const laneSequence = ++sequence;
      const state = {
        lane,
        sequence: laneSequence,
        controller,
        status: 'fetching',
        promise: null,
      };
      requests.set(lane, state);
      let fetchResult;
      try {
        fetchResult = fetchPage({ ...requestOptions, lane, signal: controller.signal, instanceId, sequence: laneSequence });
      } catch (error) {
        fetchResult = Promise.reject(error);
      }
      const task = Promise.resolve(fetchResult)
        .then(response => {
          if (controller.signal.aborted || lifecycle !== 'active') return { accepted: false, reason: 'aborted' };
          return deliverPage(response, {
            lane,
            sequence: laneSequence,
            requestContext: requestOptions,
          });
        })
        .catch(error => {
          if (controller.signal.aborted || error?.name === 'AbortError') return { accepted: false, reason: 'aborted' };
          throw error;
        })
        .finally(() => {
          if (requests.get(lane)?.sequence === laneSequence) {
            requests.delete(lane);
          }
        });
      state.promise = task;
      return task;
    }

    // "Load full content" hydration must reach the store, or a later window projection
    // re-renders the truncated payload.
    function hydrateRecord(messageId, text, onStored = null) {
      assertMutable();
      const replaced = store.hydrateEntry(messageId, text);
      // Ownership receipt: hand this exact just-written record back to its owner before publish/render.
      if (replaced && typeof onStored === 'function') {
        onStored(store.turnById(store.turnIdForKey(messageId)));
      }
      if (replaced && lifecycle === 'active') publishWindow(anchor, 'overflow-hydration');
      return replaced;
    }

    // "Show N more entries" (an elided turn's middle, fetched with `entries=`): merged into the
    // resident turn, which is then re-projected alone.
    function expandEntries(turnId, entries) {
      assertMutable();
      const expanded = store.expandEntries(turnId, entries);
      if (expanded && lifecycle === 'active') {
        publishWindow(anchor, 'entries-expanded', { changedTurnIds: [String(turnId)] });
      }
      return expanded;
    }

    function transitionLoading(next) {
      assertMutable();
      const snapshot = loading.transition(next);
      return snapshot.loading;
    }

    function setAnchor(nextAnchor = {}) {
      assertMutable();
      anchor = {
        messageId: nextAnchor.messageId || null,
        turnId: nextAnchor.turnId || (nextAnchor.messageId ? store.turnIdForKey(nextAnchor.messageId) : null),
        pixelOffset: Number(nextAnchor.pixelOffset) || 0,
        followTail: nextAnchor.followTail !== false,
      };
      return anchor;
    }

    function setCoordinator(nextCoordinator) {
      assertMutable();
      if (coordinator && coordinator !== nextCoordinator) coordinator.dispose?.();
      coordinator = nextCoordinator || null;
      coordinator?.setVisible?.(lifecycle === 'active');
    }

    function dispose(reason = 'session-dispose') {
      if (lifecycle === 'disposed') return;
      abortRequests();
      loading.dispose();
      clearRefreshTimer();
      refreshDebt = null;
      coordinator?.dispose?.();
      coordinator = null;
      store.dispose();
      projectionCompletions.clear();
      surface = null;
      lifecycle = 'disposed';
      onDispose?.({ sessionId, instanceId, reason });
    }

    function diagnostics() {
      const storeDiagnostics = store.diagnostics();
      const loadingDiagnostics = loading.snapshot();
      const requestLanes = {};
      for (const [lane, state] of requests) requestLanes[lane] = state.status;
      return Object.freeze({
        ...storeDiagnostics,
        sessionId,
        instanceId,
        lifecycle,
        requestLanes,
        loadingState: loadingDiagnostics.loading.state,
        loadingRevision: loadingDiagnostics.loadingRevision,
        statusTimer: loadingDiagnostics.statusTimer,
        expiredSyncedDeadline: loadingDiagnostics.expiredSyncedDeadline,
        dismissalCount: loadingDiagnostics.dismissalCount,
        renderedTurnCount: projectedRecordsLastRender,
        projectedRecordsLastRender,
        anchor: { ...anchor },
        generationResetCount,
        rangeInvalidationCount,
        conversationAnchorRestoreTotal: Object.fromEntries(anchorRestoreByOutcome),
        hiddenRetryFireCount,
        anchorFallbackCount,
        refreshDebt: refreshDebt ? { ...refreshDebt } : null,
        newerActivityCount,
        refreshTimerArmed: refreshTimer != null,
        pendingRequestCount: Array.from(requests.values()).filter(state => state.status === 'fetching').length,
        projectionOwner: 'turn-window-v4',
      });
    }

    const api = {
      abortLanes,
      activate,
      deliverLive,
      deliverPage,
      diagnostics,
      expandEntries,
      atBeginning,
      dispose,
      hasNewer,
      hasOlder,
      hydrateRecord,
      newestCursor,
      oldestCursor,
      oldestOrdinal,
      publishWindow,
      requestPage,
      resume,
      cancelRefresh,
      scheduleRefresh,
      setAnchor,
      setCoordinator,
      store,
      suspend,
      transitionLoading,
      waitForProjection,
    };
    return api;
  }

  function createConversationTimelineRegistry(options = {}) {
    const controllers = new Map();

    // Non-allocating lookup: the CURRENT controller for a session, or null. A stale async landing
    // (an overflow hydration, an elided `entries=` expansion) has to ask "is my controller still
    // the one that owns this session?"; a lookup that minted one would let an obsolete row re-own
    // the session and displace the live replacement surface.
    function get(sessionId) {
      return controllers.get(String(sessionId || '').trim()) || null;
    }

    function getOrCreate(sessionId, surfaceInstanceId, controllerOptions = {}) {
      const key = String(sessionId || '').trim();
      const existing = controllers.get(key);
      if (existing && existing.diagnostics().instanceId === Number(surfaceInstanceId)) return existing;
      existing?.dispose('surface-recreated');
      const controller = createConversationTimelineController({
        ...(options.controllerOptions || {}),
        ...controllerOptions,
        sessionId: key,
        instanceId: surfaceInstanceId,
        onDispose(info) {
          controllerOptions.onDispose?.(info);
          if (controllers.get(key) === controller) controllers.delete(key);
        },
      });
      controllers.set(key, controller);
      return controller;
    }

    function suspend(sessionId, reason) {
      controllers.get(String(sessionId || '').trim())?.suspend(reason);
    }

    function suspendAll(reason) {
      for (const controller of controllers.values()) {
        controller.suspend(reason);
        if (reason === 'document-hidden') {
          controller.scheduleRefresh({ reason: 'document-hidden', retryAfterMs: 0 });
        }
      }
    }

    function resume(sessionId, surface) {
      return controllers.get(String(sessionId || '').trim())?.resume(surface) || null;
    }

    function dispose(sessionId, reason) {
      controllers.get(String(sessionId || '').trim())?.dispose(reason);
    }

    function diagnostics() {
      return {
        controllerCount: controllers.size,
        controllers: Array.from(controllers.values(), controller => controller.diagnostics()),
      };
    }

    return { diagnostics, dispose, get, getOrCreate, resume, suspend, suspendAll };
  }

  // The bounded local owner of the Conversation tab's ASYNC hydration landings: the overflow
  // "Load full content" row and the elided "Show N more entries" row. Each starts from a row that
  // belongs to one turn of ONE controller's store and lands later — by which time the resident turn
  // object or the controller itself may have been replaced. The rule is ownership, never recency:
  // a landing may write back only into the EXACT turn object it was started for, held by the EXACT
  // controller/store that held it. Every input is trusted synchronous wiring, not network data:
  //   sessionId         the session the caller wired the callbacks for (already bound into them:
  //                     the owner check is object identity, never the id alone)
  //   getController()   read-only, non-allocating; the caller's registry lookup
  //   fetchEntries      the caller's HTTP adapter (entries cursor in, entries out)
  //   reportError       the caller's existing client-error reporter (session already bound)
  function createConversationHydrationActions({ sessionId, getController, fetchEntries, reportError } = {}) {
    // Capture the exact owner of one async landing: the controller, its store, the target turn id
    // and the exact stored turn object. `resolveTurnId(store)` names the target — the elided row
    // carries an explicit turn id, the overflow row derives it from the row's stable key. The RAW
    // resolved id is preserved (a numeric 0 is a real id, never a missing one); normalizing it for
    // lookup is the store's job, never this factory's. A missing controller or store is captured as
    // null and is re-checked at every landing.
    function captureOwner(resolveTurnId) {
      const controller = getController() || null;
      const store = controller?.store || null;
      const targetTurnId = store ? resolveTurnId(store) : null;
      return {
        controller,
        store,
        targetTurnId,
        turn: store ? store.turnById(targetTurnId) : null,
      };
    }

    // The captured owner is still current: the same controller object owns the session, it holds
    // the SAME store, it is not disposed, and that store still holds the EXACT turn object. An
    // unrelated turn's update leaves this true; a same-key replacement makes it false. A captured
    // ABSENCE of a controller is current only while the registry is still empty — absence is not
    // content authority: if a controller appears afterwards, the old completion is stale and false.
    function ownerIsCurrent(owner) {
      if (!owner.controller) return getController() === null;
      if (!owner.store) return false;
      if (getController() !== owner.controller) return false;
      if (owner.controller.store !== owner.store) return false;
      if (owner.controller.diagnostics?.().lifecycle === 'disposed') return false;
      return owner.store.turnById(owner.targetTurnId) === owner.turn;
    }

    // Only a landing that HAD an owner which has since gone stale is silent. An initialization
    // failure with no owner at all is not suppressed: it still reports and re-arms the row.
    function ownerWentStale(owner) {
      return !!owner.controller && !ownerIsCurrent(owner);
    }

    const overflowOptions = {
      // MR.attachOverflowLoader calls this ONCE per attached row and uses the returned closure for
      // that row's whole life. Nothing is captured here (a detached/staged node mints no owner):
      // the capture happens at the first actual isCurrent() call and is never rebound — a retry
      // after a network failure re-checks the same owner instead of adopting a different turn.
      forRecord(record) {
        const key = String(record?.stableKey || record?.id || '');
        let owner = null;
        let captured = false;
        function rowOwner() {
          if (!captured) {
            captured = true;
            owner = captureOwner(store => store.turnIdForKey(key));
          }
          return owner;
        }
        return {
          isCurrent() {
            return ownerIsCurrent(rowOwner());
          },
          hydrate(text) {
            const current = rowOwner();
            // A captured null turn never hydrates a key that appeared later: identity, not key.
            if (!current.turn || !ownerIsCurrent(current)) return false;
            return current.controller.hydrateRecord(key, String(text), (storedTurn) => {
              current.turn = storedTurn;
            });
          },
        };
      },
    };

    // The elided middle of a huge turn: fetch the entries the server withheld, then merge them into
    // the resident turn — but only while the captured owner is still the current one. Supersession
    // BEFORE the controller was asked to expand is silent; once the expansion is admitted (the call
    // below), a throw is the expansion's own effect — an admitted expansion replaces its own stored
    // turn — and must still be reported rather than mistaken for staleness.
    async function expandEntries(detail = {}) {
      const row = detail.row || null;
      const turnId = detail.turnId;
      const cursor = detail.entriesCursor;
      const owner = captureOwner(() => turnId);
      let admitted = false;
      const failed = (error) => {
        reportError(error, turnId);
        if (row) {
          row.disabled = false;
          row.textContent = 'Could not load entries. Retry';
        }
      };
      try {
        if (!owner.controller || !cursor) throw new Error('conversation timeline unavailable');
        const entries = await fetchEntries(cursor);
        if (!ownerIsCurrent(owner)) return;
        admitted = true;
        if (!owner.controller.expandEntries(turnId, entries)) throw new Error('turn is no longer resident');
      } catch (error) {
        if (!admitted && ownerWentStale(owner)) return;
        failed(error);
      }
    }

    return { overflowOptions, expandEntries };
  }

  return {
    createConversationTimelineController,
    createConversationTimelineRegistry,
    createConversationHydrationActions,
  };
});

(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.CTMConversationLoading = api;
})(typeof window !== 'undefined' ? window : globalThis, function () {
  'use strict';

  // The one retry ladder for a conversation page that failed transiently (prime and the older
  // lane share it): 1 s, 2 s, 4 s, 8 s, then a 10 s cap, never below the server's retryAfterMs.
  const RETRY_LADDER_MS = [1000, 2000, 4000, 8000];
  const RETRY_CAP_MS = 10000;

  function retryLadderDelay(attempt, retryAfterMs) {
    const step = Math.max(0, Number(attempt) || 0);
    const ladderDelay = step < RETRY_LADDER_MS.length ? RETRY_LADDER_MS[step] : RETRY_CAP_MS;
    return Math.max(ladderDelay, Math.max(0, Number(retryAfterMs) || 0));
  }

  function result(state, message, options = {}) {
    return {
      state,
      message,
      blocking: !!options.blocking,
      action: options.action || '',
      severity: options.severity || 'status',
      dismissKey: options.dismissKey || '',
    };
  }

  // The one liveness verdict the conversation view feeds into `live` below. The
  // caller passes the client's existing status row class (`getSessionStatus(s).cls`, already folding
  // `_exited` / `meta.liveStatus === 'exited'` / `meta.status === 'exited'` into `exited`) -- no new
  // fetch and no new state. Only `exited`, and the '' a session the client holds no record for reads
  // as, are not live: anything else (running, needs_you, resuming, review, idle) has a runtime, so
  // the verdict is never defaulted true and never defaults a live session dead.
  function isLiveConversationStatus(status) {
    const value = status === null || status === undefined ? '' : String(status);
    return value !== '' && value !== 'exited';
  }

  function deriveConversationLoadingState(input = {}) {
    const hasContent = !!input.hasContent;
    if (input.stalled) {
      return result('slow', 'Newest messages are taking longer than expected.', {
        action: 'retry', severity: 'alert', dismissKey: 'delay',
      });
    }
    if (input.error) {
      if (!hasContent) return result('initial-error', 'Conversation history could not be loaded.', {
        blocking: true, action: 'retry', severity: 'alert',
      });
      return result('retrying', 'History is delayed. Retry now.', { action: 'retry' });
    }
    if (input.retryAt) {
      const seconds = Math.max(0, Math.ceil((Number(input.retryAt) - Number(input.now ?? Date.now())) / 1000));
      const message = input.serverCatchingUp
        ? `Server is still catching up after a restart — retrying in ${seconds}s.`
        : `History is delayed. Retrying in ${seconds}s.`;
      return result('retrying', message, { action: 'retry', dismissKey: 'delay' });
    }
    if (input.backfilling) {
      return result('backfilling', 'Earlier history is still being indexed.');
    }
    // Older-history loading has no state here at all — the lane owns it
    // (its in-flight placeholder sits above the first turn). Only its FAILURE
    // is a conversation-level state, because it needs the chrome's Retry.
    if (input.olderFailed) {
      return result('older-failed', 'Older history could not be loaded — Retry', {
        action: 'retry', severity: 'alert',
      });
    }
    if (input.catchingUp) {
      const pending = Math.max(0, Number(input.pendingEvents || 0));
      return result('catching-up', pending > 0
        ? `Fetching newest responses (${pending} pending)...`
        : 'Fetching newest responses...');
    }
    if (input.requestPhase === 'initial' && !hasContent) {
      return result('initial-loading', 'Loading conversation history...', { blocking: true });
    }
    if (input.requestPhase === 'refreshing' && hasContent) {
      return result('refreshing', 'Checking for newer messages...');
    }
    // A LIVE session (an agent is running) whose transcript has zero turns
    // is not a blank panel and not an error -- the agent has simply not answered yet. The
    // caller marks liveness with `live`; every loading/error input above keeps its existing
    // state, and a session that is not live (or has content) never reaches this branch, so
    // `idle` stays the quiet default for a session with nothing to say.
    //
    // The zero-turn page the caller's `live` flag was added for is not the path a live
    // session actually takes. The v4 reader serves a page only once a canonical row exists, and
    // until then it REFUSES with a transient 503 `no_canonical_source` (lib/api/
    // session-messages/parts/01-functions.js) -- a refusal, not an empty page, so the caller
    // reports it as `transientReason`. Same meaning, same copy: the agent has not answered yet.
    // A transient refusal names WHY the reader had nothing; only `no_canonical_source` (no row
    // imported yet) is that case -- a degraded reader is still loading -- and a session that is
    // not live never claims to be waiting.
    const refusingNoCanonicalSource = !input.transientReason
      || input.transientReason === 'no_canonical_source';
    if (input.live && !hasContent && refusingNoCanonicalSource) {
      return result('awaiting-first-message',
        'Waiting for the first message — the conversation appears once the agent answers');
    }
    if (input.justSynced) return result('idle', '');
    return result('idle', '');
  }

  // The history edge is in-flow content at the TOP of the turn list.
  // The change moved every loading/error presentation out of it: in-flight older pages
  // are the lane's placeholder, and older-page failures are the chrome's
  // banner. What is left is the two states that describe the history itself.
  function deriveHistoryEdgeState(input = {}) {
    const phase = String(input.phase || 'idle');
    if (phase === 'indexing') {
      return {
        state: 'indexing',
        message: 'Earlier history is still being indexed.',
        visible: true,
        action: '',
        severity: 'status',
      };
    }
    if (phase === 'beginning') {
      const beginningAt = String(input.beginningAt || '').trim();
      return {
        state: 'beginning',
        message: beginningAt ? `Beginning of conversation · ${beginningAt}` : 'Beginning of conversation',
        visible: true,
        action: '',
        severity: 'status',
      };
    }
    return { state: 'idle', message: '', visible: false, action: '', severity: 'status' };
  }

  function semanticEqual(left, right) {
    return left?.state === right?.state
      && left?.message === right?.message
      && left?.blocking === right?.blocking
      && left?.action === right?.action
      && left?.severity === right?.severity
      && left?.dismissKey === right?.dismissKey;
  }

  function createConversationLoadingMachine(options = {}) {
    const now = typeof options.now === 'function' ? options.now : Date.now;
    const setTimer = typeof options.setTimer === 'function' ? options.setTimer : setTimeout;
    const clearTimer = typeof options.clearTimer === 'function' ? options.clearTimer : clearTimeout;
    const syncedDurationMs = Math.max(0, Number(options.syncedDurationMs ?? 1800));
    const onTransition = typeof options.onTransition === 'function' ? options.onTransition : null;
    let loading = result('idle', '');
    let loadingRevision = 0;
    let statusTimer = null;
    let dismissalCount = 0;
    let lifecycle = 'active';

    function cancelOwnedTimer() {
      if (!statusTimer) return;
      clearTimer(statusTimer.handle);
      statusTimer = null;
    }

    function transition(nextValue) {
      if (lifecycle === 'disposed') throw new Error('conversation loading machine is disposed');
      const next = {
        ...result(String(nextValue?.state || 'idle'), String(nextValue?.message || ''), nextValue),
      };
      if (semanticEqual(loading, next)) return snapshot();
      cancelOwnedTimer();
      loadingRevision += 1;
      loading = next;
      if (next.state === 'synced') {
        const ownerRevision = loadingRevision;
        const deadline = now() + syncedDurationMs;
        const handle = setTimer(() => {
          if (lifecycle === 'disposed' || loadingRevision !== ownerRevision || loading.state !== 'synced') return;
          statusTimer = null;
          dismissalCount += 1;
          loadingRevision += 1;
          loading = result('idle', '');
          onTransition?.({ ...loading }, snapshot());
        }, syncedDurationMs);
        statusTimer = { revision: ownerRevision, deadline, handle };
        handle?.unref?.();
      }
      onTransition?.({ ...loading }, snapshot());
      return snapshot();
    }

    function suspend() {
      if (lifecycle === 'disposed') return;
      lifecycle = 'suspended';
    }

    function resume() {
      if (lifecycle === 'disposed') throw new Error('conversation loading machine is disposed');
      lifecycle = 'active';
    }

    function dispose() {
      if (lifecycle === 'disposed') return;
      cancelOwnedTimer();
      loadingRevision += 1;
      lifecycle = 'disposed';
      loading = result('idle', '');
    }

    function snapshot() {
      const expiredSyncedDeadline = !!statusTimer
        && loading.state === 'synced'
        && now() > statusTimer.deadline;
      return {
        lifecycle,
        loading: { ...loading },
        loadingRevision,
        statusTimer: statusTimer ? {
          revision: statusTimer.revision,
          deadline: statusTimer.deadline,
        } : null,
        dismissalCount,
        expiredSyncedDeadline,
      };
    }

    return { dispose, resume, snapshot, suspend, transition };
  }

  return {
    createConversationLoadingMachine,
    deriveConversationLoadingState,
    deriveHistoryEdgeState,
    isLiveConversationStatus,
    retryLadderDelay,
    semanticEqual,
  };
});

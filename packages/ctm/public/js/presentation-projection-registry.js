'use strict';

(function initPresentationProjectionRegistry(root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(null);
  else root.CtmPresentationProjectionRegistry = factory(root);
})(typeof globalThis !== 'undefined' ? globalThis : this, function buildRegistry(root) {
  const REGISTERED_PROJECTION_WRITERS = [
  "dismissTunnelRotatedBanner",
  "showUpdateBanner",
  "_scheduleRestartOverlayReadinessFallback",
  "_dismissRestartOverlay",
  "_dismissRestartOverlayWithBanner",
  "showIdentityMismatchBanner",
  "hideIdentityMismatchBanner",
  "hideFdaBanner",
  "showFdaBanner",
  "renderGlobalIncidentBanner",
  "dismissGlobalIncidentBanner",
  "renderRestartBanner",
  "dismissRestartBanner",
  "_markExitBannerRendered",
  "_showLoadingOverlay",
  "_dismissLoadingOverlay",
  "_setSessionLifecycleBanner",
  "_armPostRestartOverlayForSession",
  "clearCompactBannerForActivity",
  "clearCompactBannerForLiveStatus",
  "showCompactBannerIfStale",
  "dismissCompactBanner",
  "showNewSessionModal",
  "showShortcutsModal",
  "renderResourceMapModal",
  "_clearTerminalViewReadyBackstop",
  "_forceTerminalViewReadyFromBackstop",
  "_armTerminalViewReadyBackstop",
  "_hideTerminalCurrentPromptChip",
  "_ensureTerminalCurrentPromptChip",
  "_renderCodexMcpStatusChip",
  "_queueExitBannerAfterTerminalLifecycle",
  "_ensureFinalSnapshotExitBanner",
  "_renderResumeLoadingOverlay",
  "_renderCodexResumeLoadingOverlay",
  "_ensureResumeLoadingOverlay",
  "_ensureCodexResumeLoadingOverlay",
  "_renderResumeChipFlyout",
  "_renderResumeChip",
  "_renderResumeBlockedOverlay",
  "_showResumeCwdModal",
  "showSessionEscalationBanner",
  "dismissSessionEscalationBanner",
  "showTrainingReviewModal"
];
  const NON_OCCLUDING_PRESENTATION_FUNCTIONS = Object.freeze({
    renderedFrameCoversManifest: 'Pure wake-manifest coverage predicate; performs no DOM access.',
    renderSessionInterventionChip: 'Non-overlapping status chip rendered inside the session toolbar.',
    _setConversationHistoryBanner: 'Conversation-scroll status rail; never covers the terminal surface.',
    _clearConversationHistoryBanner: 'Clears the conversation-scroll status rail, not a terminal cover.',
    _renderEmptyStateChipsIfNeeded: 'In-flow Memda empty-state actions inside the conversation list.',
    _renderChatStopChip: 'In-flow Memda chat transcript stop chip (a span in the message list); never covers the terminal.',
    _showConversationNewerChip: 'In-flow "newer activity" affordance appended to the conversation scroller chrome; never covers the terminal.',
    _hideConversationNewerChip: 'Removes the in-flow conversation "newer activity" chip; never covers the terminal surface.',
    renderLineageBanner: 'In-flow Memda lineage row inside the conversation list.',
    renderAwayBanner: 'In-flow sessions-sidebar status line; occupies layout space above the Recent search row and never covers the terminal.',
    renderProviderBanner: 'In-flow Memda chat setup notice outside terminal presentation.',
    _setLoadingOverlayLabel: 'Text-only update of an already-mounted cover label; never decides to '
      + 'show/hide/mount the overlay itself, so it owns no occlusion decision.',
    showBoundaryChip: 'Small transient segment-crossing status chip, same non-covering '
      + 'affordance as _syncAffordanceChip; fades on its own, never occludes the terminal.',
    renderUsageLimitChip: 'In-flow header status bar (role="status" aria-live="polite"); occupies layout space under the restart banner and never covers another surface.',
  });
  function installOn(target, store) {
    if (!target || !store || typeof store.registerProjectionRenderer !== 'function') return { installed: 0, missing: REGISTERED_PROJECTION_WRITERS.slice() };
    let installed = 0;
    const missing = [];
    for (const name of REGISTERED_PROJECTION_WRITERS) {
      const implementation = target[name];
      if (typeof implementation !== 'function') { missing.push(name); continue; }
      store.registerProjectionRenderer(name, function registeredProjectionWriter() {
        return implementation.apply(this, arguments);
      });
      target[name] = function projectedWriterDispatcher() {
        const args = Array.from(arguments);
        const result = store.renderProjection(name, args, { thisArg: this });
        return result && result.applied ? result.value : undefined;
      };
      installed += 1;
    }
    target.__ctmPresentationStore = store;
    return { installed, missing };
  }
  function install(store) { return installOn(root, store); }
  return {
    REGISTERED_PROJECTION_WRITERS,
    NON_OCCLUDING_PRESENTATION_FUNCTIONS,
    install,
    installOn,
  };
});

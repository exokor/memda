'use strict';

// Glue moved out of index.html to respect the file-size ceiling
// (tools/file-size-lint.js):
//   - paintSnapshotLoadingOverlayContent: content painter for the loading/resume-blocked/degraded
//     shell (`.snapshot-loading-overlay`, the ONE writer registered as the presentation-arbiter's
//     renderSession hook via _applySessionLifecycleCover). Repainted only when the
//     lifecycle/detail reference changes; no new occluding DOM writer is introduced.

(function initLifecycleCoverRender(root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.CtmLifecycleCoverRender = factory();
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function lifecycleCoverRenderFactory() {

  function paintSnapshotLoadingOverlayContent(el, entry) {
    if (el.dataset.lifecycleState === entry.lifecycle && el._lifecycleDetail === entry.detail) return;
    el.dataset.lifecycleState = entry.lifecycle; el._lifecycleDetail = entry.detail;
    el.toggleAttribute?.('aria-busy', entry.lifecycle === 'loading');
    const span = el.querySelector('.snapshot-loading-text');
    if (span) span.textContent = entry.lifecycle === 'degraded'
      ? (entry.detail?.reason ? `Terminal activation stalled (${entry.detail.reason})` : 'Terminal activation stalled')
      : (entry.detail?.resuming ? 'Resuming session…' : 'Restoring session…');
    let retryBtn = el.querySelector('.snapshot-loading-retry');
    if (entry.lifecycle === 'degraded' && typeof entry.detail?.retry === 'function') {
      if (!retryBtn) { retryBtn = document.createElement('button'); retryBtn.type = 'button'; retryBtn.className = 'snapshot-loading-retry'; retryBtn.textContent = 'Retry'; el.appendChild(retryBtn); }
      retryBtn.onclick = entry.detail.retry;
    } else if (retryBtn) retryBtn.remove();
  }

  return { paintSnapshotLoadingOverlayContent };
});

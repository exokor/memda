'use strict';

// Selecting a queue-panel target flips `qpCurrentSession` synchronously, but
// `loadQpDraftForSession` only raises `qpDraftLoading` after its first
// `verify()` round trip and replaces `qpItems` when the draft response lands.
// A bare "select then mutate" therefore races that replacement and can lose the
// mutation entirely (and `addInlineToQp` returns early with a "still loading"
// toast while `qpDraftLoading` is set). Wait for the selected target's own load
// to have settled: the panel owns this session, it is not loading, and that
// session's load state exists and has either completed its first fetch
// (generation) or terminally failed (so a failing load reports through
// assertions instead of hanging here).
async function waitForQpDraftSettled(page, sessionId) {
  await page.waitForFunction((id) => {
    if (typeof qpCurrentSession === 'undefined' || qpCurrentSession !== id) return false;
    if (typeof qpDraftLoading === 'undefined' || qpDraftLoading !== false) return false;
    const state = typeof qpDraftLoadState !== 'undefined' ? qpDraftLoadState.get(id) : null;
    return !!state && (state.generation >= 1 || state.phase === 'failed');
  }, sessionId);
}

module.exports = { waitForQpDraftSettled };

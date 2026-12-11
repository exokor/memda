'use strict';

// Background auto-resume drain, extracted from server.js _autoResumeDeferredSessions
// so the batch + coalesced-broadcast invariant is unit-testable without booting the
// whole server.
//
// Drains an ordered list of deferred-session ids in batches of `batchSize`. For each
// id it re-checks `canResume` (so a tab the user clicked mid-pass is skipped, not
// double-started) and, if resumable, awaits `startSession`. After each batch it emits
// EXACTLY ONE coalesced `broadcast()` — but only when >=1 session actually resumed in
// that batch (an all-skipped batch broadcasts nothing). A `scheduleGap(fn)` callback
// schedules the next tick after the inter-batch gap; `onComplete` fires once drained.
//
// `batchBudgetMs` is a soft wall-clock cap for one drain tick. Session start is
// intentionally indivisible (the PTY must be live before queued input flushes), so the
// cap is checked between starts. This keeps cheap restores coalesced while preventing
// a slow restore from dragging three more starts into the same event-loop window.
// `scheduleGap(fn, meta)` receives per-batch timing metadata so callers can stretch
// the next gap after a slow batch without losing the coalesced-broadcast invariant.
//
// batchSize=1 reproduces the legacy serial cadence (1 resume -> 1 broadcast -> gap):
// every resumed session is its own batch, so broadcasts == resumes.
//
// `isDrainPaused` — checked at the top of every tick — lets the drain yield
// entirely to an in-flight interactive (user-click) activation. A paused tick reschedules
// through the same `scheduleGap` (phase: 'paused') without touching `ids`/order/counts, so
// pausing/resuming never perturbs the MRU/priority sequencing below.
//
// `getTranscriptSize(id)` — when supplied — reorders EACH BATCH'S WINDOW (the next
// `batchSize` ids pulled off the front of the still-MRU/priority-ordered queue) smallest
// first before draining, so small sessions come alive before large ones within the same
// tick. Batch WINDOW SELECTION (which ids are "next up") is untouched — only the drain
// order inside one already-selected window changes. A budget cutoff mid-window requeues
// whatever in that window wasn't reached yet at the FRONT of the remaining queue (same
// relative order they already had), so nothing is skipped or reprioritized across ticks.
//
// All effects are injected (no module state), so a test can drive it synchronously
// with spies + a `scheduleGap` that calls its fn immediately.
//
// deps:
//   ids          string[]                 ordered deferred ids (snapshotted once)
//   batchSize    number                   >=1; ids drained per tick
//   getSession   (id) => session|undefined
//   canResume    (session) => boolean     re-checked per id
//   startSession async (session) => any   resumes one session
//   onError      (id, err) => void        non-fatal per-session resume error (optional)
//   broadcast    () => void               one coalesced list refresh per non-empty batch
//   scheduleGap  (fn, meta) => void       schedule next tick after the inter-batch gap
//   onComplete   () => void               all ids drained (optional)
//   batchBudgetMs number                  optional soft cap per tick; 0 disables
//   now           () => number            injectable clock for tests
//   isDrainPaused () => boolean     optional; true pauses the whole drain
//   getTranscriptSize (id) => number      optional; sorts one batch's window ascending
//   onSkip (reason, id, session) => void optional; skip reporting
//
// Accounting, zero control-flow change: the requeues of a still-resumable `false`
// start are counted as a plain NUMBER on the gap metadata (`requeues`) rather than a reason --
// the vocabulary is about causes, this is mechanics. A paused tick reports `onSkip('DrainPaused')`
// once per pause TRANSITION, not per tick, so a long pause cannot flood the lifecycle event ring.
function drainDeferredInBatches(deps) {
  const {
    ids,
    batchSize,
    batchBudgetMs,
    now,
    getSession,
    canResume,
    startSession,
    onError,
    broadcast,
    scheduleGap,
    onComplete,
    isDrainPaused,
    getTranscriptSize,
    onSkip = () => {},
  } = deps || {};
  const size = Math.max(1, Math.floor(Number(batchSize)) || 1);
  const budgetMs = Math.max(0, Math.floor(Number(batchBudgetMs)) || 0);
  const clock = typeof now === 'function' ? now : Date.now;
  // Mutable working queue — still in the caller's MRU/priority order. Batch windows are
  // peeled off the front; anything a budget cutoff leaves unattempted goes back to the
  // front (its original relative position is preserved by the filter below).
  let remaining = Array.isArray(ids) ? ids.slice() : [];
  const totalCount = remaining.length;
  // `false` starts that stayed resumable (the id goes back to the front of the
  // queue and is re-attempted after the normal gap) and the pause-transition latch. Neither
  // changes what is started, requeued, broadcast or when the drain completes.
  let requeues = 0;
  let pauseReported = false;

  async function tick() {
    if (!remaining.length) {
      if (typeof onComplete === 'function') onComplete();
      return;
    }
    if (typeof isDrainPaused === 'function' && isDrainPaused()) {
      if (!pauseReported) { pauseReported = true; onSkip('DrainPaused', '', null); }
      scheduleGap(tick, {
        phase: 'paused',
        resumedInBatch: 0,
        elapsedMs: 0,
        budgetMs,
        remaining: remaining.length,
        requeues,
      });
      return;
    }
    pauseReported = false;
    const batchWindow = remaining.slice(0, size);
    const ordered = typeof getTranscriptSize === 'function'
      ? batchWindow.slice().sort((a, b) => Number(getTranscriptSize(a) || 0) - Number(getTranscriptSize(b) || 0))
      : batchWindow;
    let resumedInBatch = 0;
    const batchStartedAt = clock();
    const processed = new Set();
    for (const id of ordered) {
      const s = getSession(id);
      if (canResume(s)) {
        try {
          const started = await startSession(s);
          const stillResumable = canResume(getSession(id));
          // The production restore seam returns false when an admission/preflight
          // condition prevented this attempt from starting. That is not completion:
          // leave the id at the front of the queue and retry after the normal gap.
          // A concurrent activation may return false after making the session live;
          // `stillResumable` distinguishes that completed race from a refusal.
          if (started !== false || !stillResumable) {
            processed.add(id);
            resumedInBatch++;
          } else {
            // A refused start that is still resumable stays at the front of the
            // queue and will be re-attempted after the gap. Counted, never capped -- the cap
            // decision needs this counter's live data first.
            requeues++;
          }
        } catch (e) {
          if (typeof onError === 'function') onError(id, e);
          // Preserve the established per-session error policy: report the error
          // and continue the finite drain rather than retrying an exception forever.
          processed.add(id);
        }
      } else {
        // The user (or another activation path) completed/skipped this id while it
        // waited in the background queue; consume it exactly once.
        processed.add(id);
      }
      if (
        budgetMs > 0
        && resumedInBatch > 0
        && remaining.length - processed.size > 0
        && clock() - batchStartedAt >= budgetMs
      ) {
        break;
      }
    }
    // Drop exactly the ids attempted this tick; anything left in `ordered` (budget
    // cutoff) stays in `remaining`, in its original relative order, at the front.
    remaining = remaining.filter((id) => !processed.has(id));
    const elapsedMs = Math.max(0, clock() - batchStartedAt);
    // One session-list refresh for the whole batch; an all-skipped batch is silent.
    if (resumedInBatch > 0 && typeof broadcast === 'function') broadcast();
    scheduleGap(tick, {
      phase: 'batch',
      resumedInBatch,
      elapsedMs,
      budgetMs,
      remaining: remaining.length,
      requeues,
    });
  }

  // First tick is scheduled through the same gap (the original kicked off with
  // setTimeout(resumeNext, gap) after the identity-cache prebuild settled).
  scheduleGap(tick, { phase: 'initial', resumedInBatch: 0, elapsedMs: 0, budgetMs, remaining: totalCount, requeues });
}

module.exports = { drainDeferredInBatches };

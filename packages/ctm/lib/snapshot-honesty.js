'use strict';

// Pure, unit-testable decision backing server.js's
// _snapshotSessionScrollbackToFile "shallow-overwrite skip" guard. Kept out of server.js
// -- which cannot be required as a pure module in tests -- so the ratio/composed-flag edge
// cases have real unit coverage instead of only being exercised indirectly through the
// full server.
//
// THE PROBLEM THIS GUARDS: a codex/claude rollout-history session's live serialize always
// asks the mirror for scrollback:0 (viewport-only -- see server.js's useRolloutHistory
// branch in _serializeSessionSnapshot); the FULL depth is meant to come from
// _composeCodexRolloutResp's async rollout-render, which is cached lazily and can bail
// (schedule a render, return the native viewport-only resp unchanged) when nothing is
// cached yet. If a periodic/shutdown snapshot fires in that gap, writing that bailed
// viewport-only `resp.data` over an existing on-disk snapshot that already held the full
// composed history is a REGRESSION disguised as a routine snapshot -- the file goes from
// "deep" to "shallow" silently, and a restart restores far less than the process actually
// had. This module decides whether that overwrite should be skipped, keeping the old
// (deeper) file until a genuinely composed render is available to replace it.
//
// `ratio` (SNAPSHOT_SHALLOW_OVERWRITE_RATIO, default 4): the existing record's bytes must
// be at least `ratio` times the candidate write's bytes for the write to look like a
// genuine depth regression rather than ordinary legitimate shrinkage (e.g. a real
// scrollback clear, or a session that has simply produced less output since its last
// snapshot). A candidate write that is NOT smaller than that, or that IS a genuinely
// composed rollout render, is never skipped.
function shouldSkipShallowOverwrite({ existingBytes, newBytes, rolloutComposed, ratio = 4 }) {
  // A composed render (rolloutComposed === true) is the FULL-depth write this guard exists
  // to protect the file for -- never skip it, regardless of size (a genuinely shorter
  // composed history, e.g. after a scrollback clear, is still the honest current state).
  if (rolloutComposed === true) return false;
  const existing = Number(existingBytes) || 0;
  const next = Number(newBytes) || 0;
  // Nothing on disk yet, or the new write isn't actually smaller: no regression to guard
  // against -- let the write through (this also covers next === 0, which the caller's own
  // `!resp.data` check upstream already refuses to write in the first place).
  if (existing <= 0 || next <= 0) return false;
  const r = Number(ratio) > 0 ? Number(ratio) : 4;
  return existing >= next * r;
}

// Coordinate the turn-complete crash-insurance snapshot. A turn is complete
// only after its snapshot reports a successful durable write; a timeout,
// hydration refusal, or transient write failure remains eligible for a later
// settle callback to retry. Duplicate callbacks while one attempt is in flight
// are coalesced without prematurely latching success.
async function noteTurnCompleteSnapshot(session, turnToken, snapshot) {
  if (!session || typeof snapshot !== 'function') return { scheduled: false, written: false };
  let inFlight = session._turnCompleteSnapshotInFlightTokens;
  if (!(inFlight instanceof Set)) {
    inFlight = new Set();
    session._turnCompleteSnapshotInFlightTokens = inFlight;
  }
  if (session._turnCompleteSnapshotToken === turnToken || inFlight.has(turnToken)) {
    return { scheduled: false, written: false };
  }

  inFlight.add(turnToken);
  try {
    const written = await snapshot() === true;
    if (written) session._turnCompleteSnapshotToken = turnToken;
    return { scheduled: true, written };
  } catch {
    return { scheduled: true, written: false };
  } finally {
    inFlight.delete(turnToken);
  }
}

module.exports = {
  noteTurnCompleteSnapshot,
  shouldSkipShallowOverwrite,
  SNAPSHOT_SHALLOW_OVERWRITE_DEFAULT_RATIO: 4,
};

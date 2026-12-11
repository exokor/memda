'use strict';

// `actionable` is
// a direct read of what the client reported, no longer derived from the divergence verdict
// (wedged || lockedWithoutDivergence). Deriving it from the verdict could reset the tracker's run to
// zero on every alternating disagree/agree report, so a stream alternating wedged=true /
// lockedWithoutDivergence-agreeing would never reach 3-consecutive and a genuinely locked session
// would stay input-locked while divergence rows kept being logged.
// Actionable = input actually closed, PTY not reported dead, not a by-design read-only lock, and
// not a designed refusal (provider_prompt_unverified, or the read_only blocker) — the latter
// two are locked FOREVER by design and must never trip the tracker however long they persist.
// Mixed-version note: an old client without the readOnly/blocker fields behaves like the
// earlier report; the reseed actor's debounce + budget still bound it.
function computeWedgeActionable(details = {}) {
  const blockerStr = String(details.blocker || '');
  return details.inputEnabled === false
    && details.ptyAlive !== false
    && details.readOnly !== true
    && blockerStr !== 'provider_prompt_unverified'
    && blockerStr !== 'read_only';
}

function activationRemediationDeferred(record, now = Date.now()) {
  const deadlineAt = Number(record?.deadlineAt || 0);
  const phase = String(record?.phase || '');
  const inFlight = phase === 'measuring' || phase === 'requesting'
    || phase === 'awaiting-history' || phase === 'applying-history' || phase === 'awaiting-live';
  return !!record && record.cancelled !== true && inFlight && deadlineAt > Number(now || 0);
}

module.exports = { computeWedgeActionable, activationRemediationDeferred };

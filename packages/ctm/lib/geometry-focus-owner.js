'use strict';

function hasLiveGeometryOwner({ owner, clients }) {
  return !!owner
    && Array.isArray(clients)
    && clients.includes(owner)
    && owner.readyState === 1
    && owner.clientBuild?.geometryOwnerEligible !== false;
}

// Geometry-owner INELIGIBILITY is relative, never absolute. A client reports
// geometryOwnerEligible=false while its bundle predates a pending backend restart
// (the explicit installed-update flow: backendRestartRequired && hidden/blurred-idle). That flag
// must make the tab LOSE arbitration to an eligible viewer — not ban it from owning.
// Treated as an absolute ban, a sole viewer would be left with NO possible owner: every hide
// demotes the only tab as 'restart-required-stale-tab', each demotion kills the in-flight
// activation, election returns null so the only visible tab renders as a secondary, re-claims
// fail with 'owner-ineligible', and terminal input stays locked until the next restart — which
// can be hours or days away.
function staleOwnerArbitration({ candidateEligible, eligibleCompetitorExists }) {
  if (candidateEligible !== false) return { allowed: true, reason: 'eligible' };
  if (eligibleCompetitorExists === true) return { allowed: false, reason: 'eligible-competitor' };
  return { allowed: true, reason: 'sole-viewer-fallback' };
}

function shouldClaimGeometryFocus({
  ownerIsLive,
  ownerIsRequester,
}) {
  return !ownerIsLive || ownerIsRequester;
}

function geometryFocusClaimDecision({
  ownerIsLive,
  ownerIsRequester,
  interaction = false,
  ownerClaimedAt = 0,
  departGraceUntil = 0,
  now = Date.now(),
  minHoldMs = 10_000,
}) {
  if (ownerIsRequester) return { action: 'retain', reason: 'already-owner' };
  if (!ownerIsLive) {
    if (!interaction && departGraceUntil > now) {
      return { action: 'park', dueAt: departGraceUntil, reason: 'departure-grace' };
    }
    return { action: 'claim', reason: interaction ? 'interaction' : 'unowned' };
  }
  if (!interaction) return { action: 'retain', reason: 'non-interaction' };
  const dueAt = Math.max(0, Number(ownerClaimedAt) || 0) + Math.max(0, Number(minHoldMs) || 0);
  if (dueAt > now) return { action: 'queue', dueAt, reason: 'minimum-hold' };
  return { action: 'claim', reason: 'hold-expired' };
}

module.exports = {
  hasLiveGeometryOwner,
  geometryFocusClaimDecision,
  shouldClaimGeometryFocus,
  staleOwnerArbitration,
};

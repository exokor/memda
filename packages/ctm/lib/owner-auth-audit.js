'use strict';

function ownerLifecycleDetails(event) {
  if (!event || typeof event !== 'object'
    || !['microsoft_owner_lifecycle', 'microsoft_owner_error'].includes(event.event)) return null;
  const safe = { event: event.event };
  if (typeof event.operation === 'string' && /^[A-Za-z0-9_-]{1,64}$/u.test(event.operation)) safe.operation = event.operation;
  if (event.outcome === 'success' || event.outcome === 'failure') safe.outcome = event.outcome;
  if (Number.isSafeInteger(event.generation) && event.generation >= 0) safe.generation = event.generation;
  if (typeof event.sessionHash === 'string' && /^[a-f0-9]{16}$/u.test(event.sessionHash)) safe.sessionHash = event.sessionHash;
  if (typeof event.code === 'string' && /^owner_[a-z0-9_]{1,64}$/u.test(event.code)) safe.code = event.code;
  return safe;
}

function createOwnerLifecycleAudit(auditAuthDecision) {
  return (event) => {
    const safe = ownerLifecycleDetails(event);
    if (!safe) return;
    auditAuthDecision({
      req: null, auth: null, rule: { scope: 'owner' },
      decision: { ok: safe.event === 'microsoft_owner_lifecycle' && safe.outcome === 'success', code: safe.code || '' },
      route: 'microsoft-owner-lifecycle', action: 'microsoft_owner_lifecycle', ownerLifecycle: safe,
    });
  };
}

module.exports = { ownerLifecycleDetails, createOwnerLifecycleAudit };

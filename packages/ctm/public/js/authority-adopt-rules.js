(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.AuthorityAdoptRules = api;
})(typeof window !== 'undefined' ? window : globalThis, function () {
  'use strict';

  // Most
  // 'terminal-authority-divergence' reports carried reconcilable=false because the
  // reconciler (lib/attachment-reconciler.js _computeDiff) only reads structural facts
  // (epoch/phase/rows/cols/measurementId/seq-lag) — it has no repair rule for the WIDER set of
  // facts the CLASSIFIER (lib/terminal-authority-divergence.js COMPARED_FIELDS) can name, so
  // persistent divergence rode a 45s timer straight into a 4011 socket teardown.
  //
  // This table is the completeness contract, checked by tests/authority-adopt-completeness.test.js:
  // every field COMPARED_FIELDS can name gets an entry here, so a field added to the classifier
  // with no matching adopt rule fails a test instead of silently riding the timer to a close.
  //
  //   'void-lease'         -- the client wrongly believes it owns the geometry lease (or the
  //                            owner generation moved under it). Adopt by voiding the belief via
  //                            _voidGeometryLeaseBelief(s, 'authority-adopt') + ledger invalidate +
  //                            null measurement + (when visible) immediate re-claim -- mirrors the
  //                            revoke handler, index.html _onTerminalGeometryOwnerRevoked, exactly.
  //   'remeasure'          -- the grid identity (measurementId/cols/rows) disagrees. Adopt by
  //                            invalidating the measurement ledger and re-measuring through the
  //                            SAME path the revoke handler uses, _reclaimGeometryAfterRevoke --
  //                            never a new one.
  //   'requery-activation' -- the activation record (epoch/phase) disagrees. No client-side
  //                            adoption is expressed as a fresh StateSync keyframe, never a
  //                            direct field write or timer.
  //   { exempt: reason }   -- documented as unhandled; a field carrying this rule can never make
  //                            a divergence reconcilable, by design (nothing above silently drops
  //                            a field: every COMPARED_FIELDS entry is either a real adopt rule or
  //                            an explicit, reasoned exemption).
  //
  // Every COMPARED_FIELDS entry currently has a real (non-exempt) rule -- after this change the
  // leaseOwner/measurement/activation shapes all log reconcilable=true. 'leaseOwner' itself is
  // not a COMPARED_FIELDS entry (lib/terminal-authority-divergence.js synthesizes it separately
  // for the "client believes it owns a lease the server disagrees about" case) but is included
  // here too since the client's adopt dispatch keys off the same divergence field name the
  // classifier emits.
  const ADOPT_RULES = Object.freeze({
    leaseOwner: 'void-lease',
    ownerGeneration: 'void-lease',
    measurementId: 'remeasure',
    cols: 'remeasure',
    rows: 'remeasure',
    activationEpoch: 'requery-activation',
    activationPhase: 'requery-activation',
  });

  function ruleFor(field) {
    return Object.prototype.hasOwnProperty.call(ADOPT_RULES, field) ? ADOPT_RULES[field] : null;
  }

  function isExemptRule(rule) {
    return !!(rule && typeof rule === 'object' && typeof rule.exempt === 'string' && rule.exempt);
  }

  function isFieldReconcilable(field) {
    const rule = ruleFor(field);
    if (!rule) return false; // no rule at all -- never silently call this reconcilable
    return !isExemptRule(rule);
  }

  // fields: the diverged field names (verdict.fields from diffTerminalAuthority). A clean report
  // (no diverged fields) is trivially reconcilable -- there is nothing to reconcile.
  function isReconcilable(fields) {
    if (!Array.isArray(fields) || fields.length === 0) return true;
    return fields.every(isFieldReconcilable);
  }

  return {
    ADOPT_RULES,
    ruleFor,
    isExemptRule,
    isFieldReconcilable,
    isReconcilable,
  };
});

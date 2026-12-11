/* ===================================================================
   CTMHistoryViewObservation — typed history-view namespace observations
   Copies the two proof/error pairs off a local transport reply as frozen,
   by-value, own-data-only metadata. A transport that only resolves it lazily
   (public/js/memda-session.js) keeps its exact legacy behaviour when this
   module, or the codec it adapts, is not loaded.
   Exposes window.CTMHistoryViewObservation as a UMD.
   Depends on: CTMHistoryViewProof (js/history-view-proof.js), optional.
   =================================================================== */
(function(root, factory) {
  'use strict';
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('./history-view-proof'));
    return;
  }
  var codec = root
    ? (root.CTMHistoryViewProof || (root.window && root.window.CTMHistoryViewProof))
    : null;
  var api = factory(codec || null);
  if (root) root.CTMHistoryViewObservation = api;
  if (root && root.window && root.window !== root) {
    root.window.CTMHistoryViewObservation = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function(codec) {
  'use strict';

  // The carrier's whole vocabulary: two independent served/target pairs, under the exact wire
  // names the server-side reader already uses (lib/conversation-read-protocol.js).
  var PROOF_PAIRS = [
    { proof: 'historyViewProof', error: 'historyViewProofError' },
    { proof: 'resumeHistoryViewProof', error: 'resumeHistoryViewProofError' },
  ];
  var NAMESPACE_READ_FAILED = 'namespace_read_failed';

  // Own DATA descriptor only. An accessor, an inherited field and a missing field are all "no
  // readable value here": the getter is never invoked and an unrelated property is never read.
  // A revoked or descriptor-hostile Proxy is unreadable input for THIS pair only.
  function ownDataValue(holder, name) {
    try {
      var descriptor = Object.getOwnPropertyDescriptor(holder, name);
      if (!descriptor || !Object.prototype.hasOwnProperty.call(descriptor, 'value')) return null;
      return { value: descriptor.value };
    } catch (error) {
      return null;
    }
  }

  // The existing codec already owns the eight-scalar grammar, the signed 64-bit revision and
  // the frozen by-value copy; this adapter only adds the view equality and the materialized
  // population requirement. No codec => an own null (never an invented source failure).
  function qualifiedProof(value, expectedView) {
    if (!codec || typeof codec.normalizeHistoryViewProof !== 'function') return null;
    var normalized = codec.normalizeHistoryViewProof(value);
    if (!normalized) return null;
    if (normalized.view !== expectedView) return null;
    if (normalized.population !== 'materialized') return null;
    return normalized;
  }

  function carryPair(source, expectedView, pair, target) {
    var proof = ownDataValue(source, pair.proof);
    if (!proof) return;
    var qualified = qualifiedProof(proof.value, expectedView);
    if (qualified) {
      target[pair.proof] = qualified;
      return;
    }
    target[pair.proof] = null;
    var marker = ownDataValue(source, pair.error);
    if (marker && marker.value === NAMESPACE_READ_FAILED) {
      target[pair.error] = NAMESPACE_READ_FAILED;
    }
  }

  function historyViewObservationFields(source, expectedView) {
    // The root inspection itself is fallible: `typeof` never throws, but `Array.isArray` runs the
    // IsArray internal method, which throws for a REVOKED proxy ("Cannot perform 'IsArray' on a
    // proxy that has been revoked") — exactly the root guard the existing codec already wraps.
    // An unreadable root is no readable pairs at all, so the call declines with a NEW empty
    // container; the per-pair descriptor reads below keep their own independent guard, so one
    // unreadable pair never discards the other.
    try {
      if (!source || typeof source !== 'object' || Array.isArray(source)) return {};
    } catch (error) {
      return {};
    }
    var fields = {};
    for (var index = 0; index < PROOF_PAIRS.length; index++) {
      carryPair(source, expectedView, PROOF_PAIRS[index], fields);
    }
    return fields;
  }

  return { historyViewObservationFields: historyViewObservationFields };
});

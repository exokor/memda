(function(root, factory) {
  var api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.CTMImageNormalizeDecision = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function() {
  'use strict';

  // Do less work before the first byte:
  // the single decision-table function that both the main-thread normalizer
  // (public/js/image-normalize.js) and the worker normalizer
  // (public/js/image-normalize-worker.js) call to decide whether an image needs
  // any re-encode pass at all. Factoring it out here (rather than duplicating the
  // arithmetic in both places) is what makes "worker output === main-thread
  // output for the same input" a property of the code rather than an assertion
  // that can quietly drift — see tests/image-normalize-decision.test.js.

  var DEFAULT_MAX_LONG_EDGE = 1568;
  var DEFAULT_TARGET_BYTES = 1024 * 1024;

  // Cap at 2 candidates (WebP 0.85 -> JPEG 0.85) per measurement
  // that the 4-step main-thread ladder rarely improves on step 1 for screenshots.
  // The main-thread ladder (image-normalize.js) keeps its existing 4-step ladder
  // as the graceful-fallback path; this shorter ladder is worker-only.
  var WORKER_COMPRESSION_LADDER = [
    ['image/webp', 0.85],
    ['image/jpeg', 0.85],
  ];

  // An image already at/under the provider's long-edge budget AND
  // at/under the soft byte target needs no normalization pass -- upload the
  // clipboard blob's bytes untouched. Unknown dimensions never skip (safe
  // default -- a caller that can't measure the image should still go through
  // the full decode/encode path rather than risk shipping something oversized).
  function shouldSkipNormalize(input) {
    input = input || {};
    var size = Number(input.size || 0);
    var width = Number(input.width || 0);
    var height = Number(input.height || 0);
    var maxLongEdge = Number(input.maxLongEdge || DEFAULT_MAX_LONG_EDGE);
    var targetBytes = Number(input.targetBytes || DEFAULT_TARGET_BYTES);
    if (!(width > 0) || !(height > 0)) return false;
    var longEdge = Math.max(width, height);
    return longEdge <= maxLongEdge && size <= targetBytes;
  }

  function resizedDimensions(width, height, maxLongEdge) {
    var edge = Number(maxLongEdge || DEFAULT_MAX_LONG_EDGE);
    var scale = Math.min(1, edge / Math.max(Number(width) || 1, Number(height) || 1));
    return {
      width: Math.max(1, Math.round(Number(width) * scale)),
      height: Math.max(1, Math.round(Number(height) * scale)),
      scale: scale,
    };
  }

  // Given the ladder's candidate results (in ladder order, each { type, quality,
  // size }), pick the smallest one at/under target; if none qualify, the overall
  // smallest. Pure selection policy -- shared so worker/main-thread ladder
  // choices are provably the same algorithm even though their encoders differ.
  function pickLadderCandidate(candidates, targetBytes) {
    var target = Number(targetBytes || DEFAULT_TARGET_BYTES);
    var best = null;
    for (var i = 0; i < (candidates || []).length; i++) {
      var candidate = candidates[i];
      if (!candidate) continue;
      if (!best || candidate.size < best.size) best = candidate;
      if (candidate.size <= target) return candidate;
    }
    return best;
  }

  return {
    DEFAULT_MAX_LONG_EDGE: DEFAULT_MAX_LONG_EDGE,
    DEFAULT_TARGET_BYTES: DEFAULT_TARGET_BYTES,
    WORKER_COMPRESSION_LADDER: WORKER_COMPRESSION_LADDER,
    shouldSkipNormalize: shouldSkipNormalize,
    resizedDimensions: resizedDimensions,
    pickLadderCandidate: pickLadderCandidate,
  };
});

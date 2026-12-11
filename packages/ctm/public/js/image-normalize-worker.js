'use strict';

// Worker-side image normalize. Moves the
// createImageBitmap decode + OffscreenCanvas encode ladder off the main thread
// so a large paste (e.g. the 26.5 MB worst-case PNG) never
// produces a >50ms main-thread long task. Main thread only transfers
// the original Blob and gets back either "skip" (upload the original bytes
// untouched) or a resized/re-encoded Blob.
//
// Classic (non-module) worker so importScripts works for the shared decision
// module -- see public/js/image-normalize-decision.js. If importScripts fails
// (e.g. served from a context without it, or the shared file 404s), every
// message replies with ok:false and the main thread's caller
// (public/js/image-normalize.js) falls back to its own main-thread path --
// this file must never be the only way to normalize an image.

var CTMImageNormalizeDecision = null;
try {
  importScripts('/js/image-normalize-decision.js');
  CTMImageNormalizeDecision = self.CTMImageNormalizeDecision;
} catch (err) {
  CTMImageNormalizeDecision = null;
}

function fallbackShouldSkip(size, width, height, maxLongEdge, targetBytes) {
  if (!(width > 0) || !(height > 0)) return false;
  return Math.max(width, height) <= maxLongEdge && size <= targetBytes;
}

var LADDER = (CTMImageNormalizeDecision && CTMImageNormalizeDecision.WORKER_COMPRESSION_LADDER) || [
  ['image/webp', 0.85],
  ['image/jpeg', 0.85],
];

async function convertToBlob(canvas, type, quality) {
  if (typeof canvas.convertToBlob === 'function') return canvas.convertToBlob({ type: type, quality: quality });
  throw new Error('OffscreenCanvas.convertToBlob unavailable');
}

self.onmessage = async function(e) {
  var data = e.data || {};
  var id = data.id;
  var reply = function(payload) { self.postMessage(Object.assign({ id: id }, payload)); };
  if (typeof createImageBitmap !== 'function' || typeof OffscreenCanvas === 'undefined') {
    reply({ ok: false, error: 'createImageBitmap/OffscreenCanvas unavailable in this worker' });
    return;
  }
  var blob = data.blob;
  var maxLongEdge = Number(data.maxLongEdge) || 1568;
  var targetBytes = Number(data.targetBytes) || (1024 * 1024);
  var maxBytes = Number(data.maxBytes) || (8 * 1024 * 1024);
  var bitmap = null;
  try {
    bitmap = await createImageBitmap(blob);
    var originalWidth = bitmap.width || 0;
    var originalHeight = bitmap.height || 0;
    if (!originalWidth || !originalHeight) throw new Error('Image has no dimensions');

    var skip = CTMImageNormalizeDecision
      ? CTMImageNormalizeDecision.shouldSkipNormalize({
          size: blob.size, width: originalWidth, height: originalHeight,
          maxLongEdge: maxLongEdge, targetBytes: targetBytes,
        })
      : fallbackShouldSkip(blob.size, originalWidth, originalHeight, maxLongEdge, targetBytes);
    if (skip) {
      reply({ ok: true, skip: true, width: originalWidth, height: originalHeight });
      return;
    }

    var dims = CTMImageNormalizeDecision
      ? CTMImageNormalizeDecision.resizedDimensions(originalWidth, originalHeight, maxLongEdge)
      : { width: Math.max(1, Math.round(originalWidth * Math.min(1, maxLongEdge / Math.max(originalWidth, originalHeight)))),
          height: Math.max(1, Math.round(originalHeight * Math.min(1, maxLongEdge / Math.max(originalWidth, originalHeight)))) };
    bitmap.close();
    // createImageBitmap's own resize option (resizeQuality:'high') does the
    // decode+scale in one native step -- a "worker-native
    // pipeline" -- rather than decode-then-draw-into-canvas.
    bitmap = await createImageBitmap(blob, {
      resizeWidth: dims.width, resizeHeight: dims.height, resizeQuality: 'high',
    });
    var canvas = new OffscreenCanvas(dims.width, dims.height);
    var ctx = canvas.getContext('2d', { alpha: true });
    ctx.drawImage(bitmap, 0, 0, dims.width, dims.height);

    var candidates = [];
    for (var i = 0; i < LADDER.length; i++) {
      var type = LADDER[i][0];
      var quality = LADDER[i][1];
      try {
        var encoded = await convertToBlob(canvas, type, quality);
        if (encoded && encoded.size > 0) candidates.push({ blob: encoded, type: encoded.type || type, size: encoded.size });
      } catch (_) { /* encoder unsupported for this type -- skip candidate */ }
      // Stop early once a candidate is already at/under target (mirrors the
      // main-thread ladder's early-exit).
      if (candidates.length && candidates[candidates.length - 1].size <= targetBytes) break;
    }
    var best = CTMImageNormalizeDecision
      ? CTMImageNormalizeDecision.pickLadderCandidate(candidates, targetBytes)
      : (candidates.sort(function(a, b) { return a.size - b.size; })[0] || null);
    if (!best) throw new Error('Worker encode ladder produced no candidate');
    if (best.size > maxBytes) {
      // Hard ceiling backstop, same as the main-thread path.
      try {
        var forced = await convertToBlob(canvas, 'image/jpeg', 0.6);
        if (forced && forced.size < best.size) best = { blob: forced, type: forced.type || 'image/jpeg', size: forced.size };
      } catch (_) { /* keep best */ }
    }
    reply({
      ok: true, skip: false, blob: best.blob, mimeType: best.type,
      width: dims.width, height: dims.height, originalWidth: originalWidth, originalHeight: originalHeight,
    });
  } catch (err) {
    reply({ ok: false, error: (err && err.message) || String(err || 'worker normalize failed') });
  } finally {
    if (bitmap && typeof bitmap.close === 'function') { try { bitmap.close(); } catch (_) {} }
  }
};

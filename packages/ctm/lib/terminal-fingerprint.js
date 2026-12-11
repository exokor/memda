'use strict';
// Deterministic fingerprint of a terminal's visible grid + scrollback descriptor.
// Used on BOTH sides: the server's authoritative headless xterm and the browser
// client's xterm. Equal fingerprint => client render content matches server truth.
//
// Design choices that matter for correctness:
// - Trailing whitespace is stripped per row: xterm pads rows to `cols` with spaces,
//   so two buffers that differ only in pad width must still compare equal.
// - Dimensions (cols) are folded in: a foreign-width render IS a divergence.
// - scrollbackLen is folded in (not the whole scrollback — too expensive) so that
//   gross scrollback drift (missing/duplicated blobs above the viewport) is caught.
// - FNV-1a 32-bit: cheap, dependency-free, stable across Node and the browser.

const FNV_OFFSET = 0x811c9dc5;
const FNV_PRIME = 0x01000193;
const EMPTY_FINGERPRINT = '0:empty';

// IMPORTANT: the browser mirror (public/js/terminal-reconciler.js) MUST keep identical logic — any change here requires a matching change there, or fingerprints diverge.
function fnv1a(str, seed) {
  let h = seed >>> 0;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, FNV_PRIME);
  }
  return h >>> 0;
}

// rowStrings: array of visible-row strings (already translateToString'd on server side).
// meta: { cols, rows, scrollbackLen, scrollbackTail }
// scrollbackTail (optional): a bounded window of the most-recent scrollback ROW STRINGS
//   (the rows just above the viewport). Folded in so a stranded fragment baked IN-PLACE into
//   a scrollback row — which leaves the viewport AND the row count (scrollbackLen) unchanged —
//   is still a divergence. Without it the viewport-only fingerprint matched and the
//   authoritative keyframe (which carries the clean scrollback) was skipped, so the garble
//   never healed. Both sides MUST pass the same bounded tail (see headless-term-service
//   viewportFingerprint + public/js/terminal-reconciler clientFingerprint).
function fingerprintRows(rowStrings, meta) {
  const cols = Number(meta && meta.cols) || 0;
  const rows = Number(meta && meta.rows) || 0;
  const scrollbackLen = Number(meta && meta.scrollbackLen) || 0;
  const tail = (meta && Array.isArray(meta.scrollbackTail)) ? meta.scrollbackTail : null;
  const tailLen = tail ? tail.length : 0;
  let h = FNV_OFFSET;
  let nonEmpty = false;
  // Header binds dims + scrollback length + tail length so any of those drifting is divergence.
  h = fnv1a(`${cols}x${rows}|${scrollbackLen}|${tailLen}\n`, h);
  for (let i = 0; i < rowStrings.length; i++) {
    const trimmed = String(rowStrings[i] == null ? '' : rowStrings[i]).replace(/\s+$/, '');
    if (trimmed.length) nonEmpty = true;
    // Row index is part of the hash so reordered rows differ.
    h = fnv1a(`${i}:${trimmed}\n`, h);
  }
  // Bounded scrollback-content tail. The 's' prefix namespaces tail rows so one can never
  // collide with a viewport row at the same index.
  for (let j = 0; j < tailLen; j++) {
    const trimmed = String(tail[j] == null ? '' : tail[j]).replace(/\s+$/, '');
    if (trimmed.length) nonEmpty = true;
    h = fnv1a(`s${j}:${trimmed}\n`, h);
  }
  if (!nonEmpty) return EMPTY_FINGERPRINT;
  return `${cols}x${rows}:${h.toString(16)}`;
}

module.exports = { fingerprintRows, EMPTY_FINGERPRINT, fnv1a };

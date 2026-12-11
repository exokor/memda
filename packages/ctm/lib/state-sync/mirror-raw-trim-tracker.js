'use strict';

// extractGrid's baseRow must be a MIRROR-LIFETIME-ABSOLUTE row index so it keeps
// increasing once a mirror's own xterm scrollback (MIRROR_FOREGROUND_ROWS) fills -- `baseY`
// caps there, so the bare buffer-relative `start` headless-term-service.js used to return as
// `baseRow` stalls, and lib/state-sync/frame-emitter.js's `delta = nextBase - prevBase` goes
// to 0 forever: no more scrolled-out rows, no more elision markers reach any client again for
// the rest of the session (the measured bug). `rawTrimTotal` (every row the mirror
// has ever trimmed) fixes that: `baseRow = start + rawTrimTotal` keeps growing even once
// `start` itself is pinned.
//
// When archive capture is enabled, lib/scrollback-archive-capture.js's own onTrim hook
// already counts every raw trim (getArchiveCursor().rawTrimTotal). When capture is disabled
// (CTM_SCROLLBACK_ARCHIVE=0), attachCapture's disabled branch deliberately touches nothing
// so this module hooks the SAME private trim event independently on `entry` --
// one integer add per trim, no archive writes, no serialization.
//
// `attachRawTrimFallback` also serves as the RE-hook after an RIS (`term.reset()`): an RIS
// rebuilds xterm's buffer from scratch (a brand-new backing CircularList), so any prior
// subscription is bound to a discarded list. `entry.rawTrimTotal` itself is left untouched by
// a rehook -- an RIS must not reset it (see headless-term-service.js's 'reset' case: with
// rawTrimTotal pinned and `start` dropping back near 0, baseRow correctly DROPS, which
// frame-emitter.js's surfaceIdentityChanged already treats as a clear).

function attachRawTrimFallback(entry, assertTrimHookReachable) {
  if (!entry || !entry.captureDisabled || !entry.term) return;
  try {
    if (entry._rawTrimDisposable && typeof entry._rawTrimDisposable.dispose === 'function') {
      entry._rawTrimDisposable.dispose();
    }
  } catch { /* expected: detaching from a list already replaced by an RIS has no observable effect */ }
  const lines = assertTrimHookReachable(entry.term);
  entry._rawTrimDisposable = lines.onTrim((count) => {
    entry.rawTrimTotal = Math.max(0, Number(entry.rawTrimTotal) || 0) + Math.max(0, Math.floor(Number(count) || 0));
  });
}

// The one place extractGridFromTerm/extractScrolledOutRowsAbs read the mirror-lifetime-
// absolute trim count from, regardless of which of the two tracking paths above is live.
function mirrorRawTrimTotal(entry) {
  if (!entry) return 0;
  if (entry.captureHandle && !entry.captureDisabled && typeof entry.captureHandle.getArchiveCursor === 'function') {
    return Math.max(0, Number(entry.captureHandle.getArchiveCursor().rawTrimTotal) || 0);
  }
  return Math.max(0, Number(entry.rawTrimTotal) || 0);
}

// Scroll-out reconciliation support: convert a mirror-lifetime-ABSOLUTE row range
// [startAbs, startAbs+count) to this mirror's CURRENT buffer indices (absolute row `r`
// lives at buffer index `r - rawTrimTotal`) and serialize whatever prefix of that range
// is still resident. A negative buffer index means that row has already left the
// mirror's own scrollback for good (not elsewhere in the buffer) -- this returns only
// the trailing still-resident slice (possibly empty, never partial-then-null) and lets
// the caller (lib/state-sync/frame-emitter.js) count the rest as ELIDED; those rows are
// served to a client from the archive instead. `null` is reserved for genuinely
// invalid calls (no entry/term, or garbage args) -- same degrade-to-stale-scroll
// contract this had before.
function extractScrolledOutRowsAbs(entry, startAbs, count, serializeRow) {
  if (!entry || !entry.term) return null;
  const buf = entry.term.buffer.active;
  const start = Number(startAbs) || 0;
  const n = Number(count) || 0;
  if (n <= 0 || start < 0) return null;
  const trimmed = mirrorRawTrimTotal(entry);
  const bufStart = Math.max(0, start - trimmed);
  const bufEnd = Math.min(Number(buf.length || 0), start + n - trimmed);
  if (bufEnd <= bufStart) return [];
  const out = [];
  for (let r = bufStart; r < bufEnd; r++) out.push(serializeRow(buf.getLine(r), entry.term.cols));
  return out;
}

module.exports = { attachRawTrimFallback, mirrorRawTrimTotal, extractScrolledOutRowsAbs };

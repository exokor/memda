'use strict';

// The segment
// map is a pure, virtual coordinate space over a session's history — top to
// bottom: transcript? (rows re-drawn from the provider's conversation file),
// archive? (painted rows from the scrollback archive), buffer (the live
// xterm's own normal-buffer scrollback + viewport), appView? (present only
// when the app owns the wheel: alt screen + mouse claim). Row 0 is the first
// row of the first present segment; the last row is the bottom of the last
// one. No DOM, no send, no term access — same CommonJS + globalThis factory
// pattern as public/js/terminal-wheel.js, so this stays testable in isolation
// and is the single source every gesture, scrollbar position and diagnostic
// reads.

(function initHistorySegments(root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.HistorySegments = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function buildHistorySegments() {
  /**
   * @typedef {{ kind:'transcript'|'archive'|'painted'|'buffer'|'appView', rows:number,
   *             source:'transcript'|'archive'|'painted'|'buffer'|'app', firstAbsRow?:number }} Segment
   */

  // Build the ordered segment list. transcriptRows === null/undefined/0
  // means "unknown/absent", never a zero-length transcript segment (an
  // absent segment is simply not in the array). archiveBounds is absent when
  // null or when lastRow < firstRow. buffer is always present, even at 0
  // rows; appView is present only when appOwnsWheel === true.
  function buildSegments({ provider, appOwnsWheel, transcriptRows, archiveBounds, paintedRows, bufferRows, viewportRows }) {
    void provider; // carried through facts today; not yet used to branch segment shape
    const segments = [];

    if (Number.isFinite(transcriptRows) && transcriptRows > 0) {
      segments.push({ kind: 'transcript', rows: Math.trunc(transcriptRows), source: 'transcript' });
    }

    if (archiveBounds
      && Number.isFinite(archiveBounds.firstRow)
      && Number.isFinite(archiveBounds.lastRow)
      && archiveBounds.lastRow >= archiveBounds.firstRow) {
      const firstAbsRow = Math.trunc(archiveBounds.firstRow);
      const rows = Math.trunc(archiveBounds.lastRow) - firstAbsRow + 1;
      segments.push({ kind: 'archive', rows, source: 'archive', firstAbsRow });
    }

    // The continuous reader's painted rows (the terminal's own, below the divider) are a segment of their own.
    if (Number.isFinite(paintedRows) && paintedRows > 0) segments.push({ kind: 'painted', rows: Math.trunc(paintedRows), source: 'painted' });

    segments.push({ kind: 'buffer', rows: Math.max(0, Math.trunc(Number(bufferRows) || 0)), source: 'buffer' });

    if (appOwnsWheel === true) {
      segments.push({ kind: 'appView', rows: Math.max(0, Math.trunc(Number(viewportRows) || 0)), source: 'app' });
    }

    const total = segments.reduce((sum, seg) => sum + seg.rows, 0);
    return { segments, total };
  }

  function segmentsTotal(segments) {
    return (segments || []).reduce((sum, seg) => sum + (Number(seg.rows) || 0), 0);
  }

  // Every gesture and diagnostic locates a row through this — the only
  // place that walks the segment list to find which source owns a row.
  function locate(segments, row) {
    const total = segmentsTotal(segments);
    if (total <= 0) return { index: -1, kind: null, offset: 0 };
    let r = Number(row);
    if (!Number.isFinite(r)) r = 0;
    r = Math.max(0, Math.min(total - 1, Math.trunc(r)));
    let cum = 0;
    for (let i = 0; i < segments.length; i += 1) {
      const seg = segments[i];
      const rows = Number(seg.rows) || 0;
      if (rows > 0 && r < cum + rows) return { index: i, kind: seg.kind, offset: r - cum };
      cum += rows;
    }
    // Unreachable given the clamp above, but keep locate total (never throws).
    const last = segments.length - 1;
    return { index: last, kind: segments[last].kind, offset: 0 };
  }

  // A seam is the first row of a segment other than the first one —
  // that is where the reader draws a separator row.
  function seamAt(segments, row) {
    const r = Number(row);
    if (!Number.isFinite(r)) return null;
    const ri = Math.trunc(r);
    let cum = 0;
    for (let i = 0; i < segments.length; i += 1) {
      const seg = segments[i];
      const rows = Number(seg.rows) || 0;
      if (rows > 0 && i > 0 && ri === cum) return { from: segments[i - 1].kind, to: seg.kind };
      cum += rows;
    }
    return null;
  }

  // The unified scrollbar's thumb over the whole segment-map extent.
  // thumbSize floors at 0.02 so a huge history still leaves a draggable
  // thumb; thumbStart is clamped so the thumb never runs off the bottom.
  function scrollbarModel(segments, total, viewportRows, row) {
    void segments;
    const t = Number(total) || 0;
    if (t <= 0) return { thumbStart: 0, thumbSize: 1, extent: 0 };
    const vp = Math.max(0, Number(viewportRows) || 0);
    const thumbSize = Math.max(0.02, Math.min(1, vp / t));
    let r = Number(row);
    if (!Number.isFinite(r)) r = 0;
    r = Math.max(0, Math.min(t - 1, r));
    let thumbStart = r / t;
    thumbStart = Math.max(0, Math.min(thumbStart, 1 - thumbSize));
    return { thumbStart, thumbSize, extent: t };
  }

  // Separator text drawn inside the reader at each seam. The
  // transcript->live seam (the continuous reader's own bottom edge, transcript segment above
  // a byte-exact live-screen snapshot) reads differently from the transcript->archive/appView
  // seam (`transcript`, unchanged wording) -- the continuous reader bypasses
  // Claude's own in-app scrollback by design, and the seam row says so.
  const SEAM_TEXT = Object.freeze({
    transcript: '──── older history · re-drawn from transcript, not the original screen ────',
    // the continuous reader's divider says how the join was decided.
    joinProven: '──── older history · re-drawn from transcript · terminal rows below ────',
    // a twin lies on the live screen below its first content rows: `repeat` of those rows repeat transcript rows, `extra` are not in the transcript at all
    joinOverlap: (repeat, extra) => '──── older history · re-drawn from transcript' + (repeat ? ' · the next ' + repeat + ' rows repeat rows above' : '')
      + (extra ? ' · ' + extra + ' terminal rows above the join are not in the transcript' : '') + ' ────',
    joinUnproven: '──── older history · re-drawn from transcript · join not proven · rows may repeat ────', // no proof (also before any page landed): the whole known page shows
    archive: '──── older history · from file ────',
    loadFailed: '──── Couldn\'t load older history · scroll to retry ────', // Retries exhausted, the next scroll frame tries again
    gap: (n, reason) => `──── ${n} rows removed (${reason}) ────`,
    // A stretch boundary of the painted rows the recorder could not prove (reason: cols | nothing | holds | leave | close | restart): rows on either side may be missing or repeat
    gapBreak: (reason) => '──── ' + ({ cols: 'width changed', nothing: 'screen replaced', holds: 'join not proven', leave: 'left the screen', close: 'session host closed', restart: 'session host restarted' }[reason] || reason) + ' · rows may be missing or repeat ────',
  });

  // Corrected (the shipped fix): the separator row was drawn
  // `\x1b[2m` (dim) -- on a real terminal palette that is barely visible next to the
  // surrounding default-colour rows, which is exactly the live defect this round fixes. Every
  // seam drawer now shares ONE frozen style (steel blue, NOT dim) instead of each call site
  // hand-rolling its own `\x1b[2m...\x1b[0m` wrap.
  const SEAM_STYLE = Object.freeze({ open: '\x1b[38;5;110m', reset: '\x1b[0m' });

  // Centres `text` inside a `─` rule padded to `cols` (the reader's column count),
  // coloured with SEAM_STYLE, reset at the end -- pure, no DOM/clock access, matching this
  // module's own contract. `text` is used VERBATIM (SEAM_TEXT's wording is unchanged by this
  // round): it already carries its own short `────` decoration, so this just pads that
  // out to the full pane width. Fallback when `cols` is not a usable positive integer: the bare
  // label in the same colour, unpadded.
  function seamRow(text, cols) {
    const label = String(text == null ? '' : text);
    const width = Number.isFinite(cols) && cols > 0 ? Math.max(1, Math.floor(cols)) : null;
    if (!width) return SEAM_STYLE.open + label + SEAM_STYLE.reset;
    const padded = ` ${label} `;
    if (padded.length >= width) return SEAM_STYLE.open + label + SEAM_STYLE.reset;
    const fill = width - padded.length;
    const left = Math.floor(fill / 2);
    const right = fill - left;
    const row = '─'.repeat(left) + padded + '─'.repeat(right);
    return SEAM_STYLE.open + row + SEAM_STYLE.reset;
  }

  // Transient boundary-chip text. `continueReading` is shown when a
  // resumed reader re-enters at a parked bookmark instead of a fresh entry -- same 1.5s
  // fade as every other chip here. The old sticky
  // "live content updated" chip entry is deleted along with the frozen-copy frame watcher
  // it existed for.
  const CHIP_TEXT = Object.freeze({
    transcript: 'Re-drawn from transcript', archive: 'From file', live: 'Back to live',
    continueReading: 'Continue reading',
  });

  const CHIP_MS = 1500;

  return Object.freeze({
    buildSegments,
    locate,
    seamAt,
    scrollbarModel,
    SEAM_TEXT,
    SEAM_STYLE,
    seamRow,
    CHIP_TEXT,
    CHIP_MS,
  });
});

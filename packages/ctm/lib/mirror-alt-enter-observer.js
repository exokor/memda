'use strict';

// A permanent diagnostic, not a heal. Registers a CSI `?h` handler next
// to lib/scrollback-clear-lifecycle.js's clear-lifecycle handler and reads the normal
// buffer BEFORE xterm applies an alt-screen entry (?47h / ?1047h / ?1049h), so it can
// report how many non-blank normal rows the alt screen is about to cover and whether
// the covered rows include the history/live seam marker. It never consumes the
// sequence and never changes terminal behaviour.
const { CONTENT_SEAM_TEXT, SEAM_STALE_TEXT, SEAM_NEWER_TRANSCRIPT_MARKER } = require('./codex-rollout-snapshot');

const ALT_SCREEN_MODES = new Set([47, 1047, 1049]);

function paramNumbers(params) {
  const out = [];
  if (!Array.isArray(params)) return out;
  for (const p of params) {
    if (typeof p === 'number') out.push(p);
    // sub-params (arrays) are not part of the alt-screen mode set -- ignore them.
  }
  return out;
}

function attachAltEnterObserver(term, { sessionId, isSeeded, recordDiagnostic }) {
  function onSetMode(params) {
    // Already alternate: nothing to cover, and no future entry to observe here either
    // (the matching ?l will flip back to normal first).
    if (term.buffer.active.type !== 'normal') return false;
    const nums = paramNumbers(params);
    if (!nums.some((n) => ALT_SCREEN_MODES.has(n))) return false;

    try {
      const normal = term.buffer.normal;
      const baseY = Number(normal?.baseY) || 0;
      const rows = Number(term.rows) || 0;
      let coveredNonBlankRows = 0;
      let coversSeamMarker = false;
      for (let i = 0; i < rows; i++) {
        const line = normal.getLine(baseY + i);
        if (!line) continue;
        const text = line.translateToString(true).trim();
        if (!text) continue;
        coveredNonBlankRows++;
        if (text.includes(CONTENT_SEAM_TEXT) || text.includes(SEAM_STALE_TEXT) || text.includes(SEAM_NEWER_TRANSCRIPT_MARKER)) coversSeamMarker = true;
      }
      if (coveredNonBlankRows > 0 && typeof recordDiagnostic === 'function') {
        recordDiagnostic('mirror-alt-enter-covered-rows', {
          sessionId,
          coveredNonBlankRows,
          coversSeamMarker,
          seeded: !!isSeeded(),
          baseY,
          rows,
        });
      }
    } catch { /* expected: a diagnostic failure must never affect the terminal */ }

    // Never consume: the real alt-screen entry must still happen.
    return false;
  }

  const handle = term.parser.registerCsiHandler({ prefix: '?', final: 'h' }, onSetMode);
  return {
    dispose() {
      try { handle?.dispose?.(); } catch { /* expected: terminal reset may already detach it */ }
    },
  };
}

module.exports = { attachAltEnterObserver };

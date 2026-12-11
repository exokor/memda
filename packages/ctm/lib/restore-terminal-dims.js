'use strict';

const DEFAULT_COLS = 120;
const DEFAULT_ROWS = 30;

function positiveInt(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.trunc(n);
}

function gridFrom(cols, rows) {
  const c = positiveInt(cols);
  const r = positiveInt(rows);
  return c > 0 && r > 0 ? { cols: c, rows: r } : null;
}

function defaultGrid(fallbackCols, fallbackRows) {
  return gridFrom(fallbackCols, fallbackRows) || { cols: DEFAULT_COLS, rows: DEFAULT_ROWS };
}

function gridsDiffer(a, b) {
  return !!(a && b && (a.cols !== b.cols || a.rows !== b.rows));
}

function resolveRestoreSpawnGrid(options = {}) {
  const requested = gridFrom(options.requestedCols, options.requestedRows);
  const seed = gridFrom(options.seedCols, options.seedRows);
  const fallback = defaultGrid(options.fallbackCols, options.fallbackRows);
  const measured = options.terminalDimsMeasured === true;

  if (seed && !measured) {
    return {
      ...seed,
      source: 'restore-seed',
      overridden: gridsDiffer(requested, seed),
      requested,
    };
  }
  if (requested) {
    return {
      ...requested,
      source: measured ? 'measured-request' : 'request',
      overridden: false,
      requested,
    };
  }
  if (seed) {
    return {
      ...seed,
      source: 'restore-seed-missing-request',
      overridden: false,
      requested: null,
    };
  }
  return {
    ...fallback,
    source: 'fallback',
    overridden: false,
    requested: null,
  };
}

function resolveRestoredHeadlessRequestGrid(options = {}) {
  const requested = gridFrom(options.requestedCols, options.requestedRows);
  const authoritative = gridFrom(options.authoritativeCols, options.authoritativeRows);
  const fallback = defaultGrid(options.fallbackCols, options.fallbackRows);
  const measured = options.terminalDimsMeasured === true && options.prewarm !== true;
  const hasRestoredHeadlessSeed = options.hasRestoredHeadlessSeed === true;

  if (hasRestoredHeadlessSeed && authoritative && !measured) {
    return {
      ...authoritative,
      source: options.prewarm ? 'restored-authoritative-prewarm' : 'restored-authoritative-unmeasured',
      overridden: gridsDiffer(requested, authoritative),
      requested,
    };
  }
  if (requested) {
    return {
      ...requested,
      source: measured ? 'measured-request' : 'request',
      overridden: false,
      requested,
    };
  }
  if (authoritative) {
    return {
      ...authoritative,
      source: 'authoritative-missing-request',
      overridden: false,
      requested: null,
    };
  }
  return {
    ...fallback,
    source: 'fallback',
    overridden: false,
    requested: null,
  };
}

// W3 restore-seed dims consistency: the persisted scrollback snapshot's dims (seedCols/seedRows)
// can disagree with the PTY's actual spawn grid (ptyCols/ptyRows) — resolveRestoreSpawnGrid above
// prefers a MEASURED client request over the seed, so a restore-create can legitimately spawn the
// PTY at dims different from the seed it was captured at. Tracking the seed's OWN dims as
// "authoritative" downstream (resolveRestoredHeadlessRequestGrid's authoritativeCols/Rows) made
// every consumer believe the mirror was at the seed's dims while the PTY/headless were actually at
// a different grid — a permanent disagreement that turned a small fit resize into an indefinitely
// held one.
// This resolves which dims the SEED should be tracked/served at: the PTY's actual spawn grid when
// they disagree (content bytes are left untouched — re-rendering them is out of scope), the seed's
// own dims otherwise.
function resolveRestoreSeedEffectiveGrid(options = {}) {
  const seed = gridFrom(options.seedCols, options.seedRows);
  const pty = gridFrom(options.ptyCols, options.ptyRows);
  if (!seed) return { cols: 0, rows: 0, mismatch: false };
  if (!pty) return { ...seed, mismatch: false };
  const mismatch = gridsDiffer(seed, pty);
  return mismatch ? { ...pty, mismatch: true } : { ...seed, mismatch: false };
}

module.exports = {
  DEFAULT_COLS,
  DEFAULT_ROWS,
  gridFrom,
  resolveRestoreSpawnGrid,
  resolveRestoredHeadlessRequestGrid,
  resolveRestoreSeedEffectiveGrid,
};

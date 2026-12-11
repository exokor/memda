'use strict';

const XTERM_DEFAULT_COLS = 80;
const XTERM_DEFAULT_ROWS = 24;
const MAX_GRID_DIMENSION = 1000;
const GRID_SOURCES = new Set(['measured', 'default', 'inherited', 'restored']);

function normalizedDimension(value) {
  const number = Math.floor(Number(value));
  return Number.isFinite(number) ? number : 0;
}

function classifyInboundGrid(message = {}) {
  const msg = message && typeof message === 'object' ? message : {};
  const hasGridSource = Object.prototype.hasOwnProperty.call(msg, 'gridSource');
  const candidate = typeof msg.gridSource === 'string' ? msg.gridSource : '';
  // One-release compatibility for clients loaded before gridSource shipped.
  const source = !hasGridSource && msg.terminalDimsMeasured === true
    ? 'measured'
    : (GRID_SOURCES.has(candidate) ? candidate : 'default');
  const cols = normalizedDimension(msg.cols);
  const rows = normalizedDimension(msg.rows);
  let reason = '';
  if (cols <= 0 || rows <= 0) reason = 'nonpositive';
  else if (cols > MAX_GRID_DIMENSION || rows > MAX_GRID_DIMENSION) reason = 'out-of-range';
  return {
    source,
    cols,
    rows,
    valid: reason === '',
    reason,
  };
}

function mayDrivePtyResize(value = {}) {
  let verdict;
  if (value && Object.prototype.hasOwnProperty.call(value, 'valid')) {
    verdict = value;
  } else if (value && GRID_SOURCES.has(value.source)) {
    verdict = {
      source: value.source,
      cols: normalizedDimension(value.cols),
      rows: normalizedDimension(value.rows),
    };
  } else {
    verdict = classifyInboundGrid(value);
  }
  if (verdict.cols <= 0 || verdict.rows <= 0) return { allow: false, reason: 'nonpositive' };
  if (verdict.cols > MAX_GRID_DIMENSION || verdict.rows > MAX_GRID_DIMENSION) {
    return { allow: false, reason: 'out-of-range' };
  }
  if (verdict.source !== 'measured') return { allow: false, reason: 'unmeasured' };
  return { allow: true, reason: 'measured' };
}

function looksLikeXtermDefault(cols, rows) {
  return normalizedDimension(cols) === XTERM_DEFAULT_COLS
    && normalizedDimension(rows) === XTERM_DEFAULT_ROWS;
}

function mayHoldGeometryFocus(viewer = {}) {
  return mayDrivePtyResize(viewer).allow;
}

module.exports = {
  XTERM_DEFAULT_COLS,
  XTERM_DEFAULT_ROWS,
  classifyInboundGrid,
  looksLikeXtermDefault,
  mayDrivePtyResize,
  mayHoldGeometryFocus,
};

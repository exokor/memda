'use strict';

const DEFAULT_DURABLE_STALE_RENDER_MS = 5 * 60 * 1000;
const DEFAULT_STALE_ROWS_ALARM_MS = 10 * 60 * 1000;

function _positiveNumber(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function selectHistoryLineCap(input = {}) {
  const normalMaxLines = _positiveNumber(input.normalMaxLines, 1000);
  const reflowMaxLines = Math.max(normalMaxLines, _positiveNumber(input.reflowMaxLines, normalMaxLines));
  const cols = Number(input.cols) || 0;
  const lastComposedCols = Number(input.lastComposedCols) || 0;
  const widthChanged = !!input.isReflow && cols > 0 && lastComposedCols > 0 && cols !== lastComposedCols;
  return {
    cap: widthChanged ? reflowMaxLines : normalMaxLines,
    reflowWidthChanged: widthChanged,
  };
}

function durableStaleRenderMaxAgeMs(value) {
  if (value === null || value === undefined || value === '') return DEFAULT_DURABLE_STALE_RENDER_MS;
  const n = Number(value);
  if (!Number.isFinite(n)) return DEFAULT_DURABLE_STALE_RENDER_MS;
  return Math.max(0, n);
}

function canReuseDurableHistoryRender(input = {}) {
  if (!input.durable) return false;
  const rc = input.cacheEntry;
  if (!rc || !rc.ansi) return false;
  if (String(rc.lookupId || '') !== String(input.lookupId || '')) return false;
  if (String(rc.sourceKey || '') !== String(input.sourceKey || '')) return false;
  if (Number(rc.cols || 0) !== Number(input.cols || 0)) return false;
  if (Number(rc.historyLineCap || rc.bound || 0) !== Number(input.historyLineCap || 0)) return false;
  if (String(rc.rendererVersion ?? '') !== String(input.rendererVersion ?? '')) return false;
  if ((rc.historyRenderFidelity !== false) !== (input.historyRenderFidelity !== false)) return false;

  const cachedCount = Number(rc.rowBaseCount ?? rc.rowMessages ?? rc.messages ?? 0);
  const currentCount = Number(input.rowBaseCount || 0);
  if (cachedCount > 0 && currentCount > 0 && currentCount < cachedCount) return false;

  const ageMs = Math.max(0, Number(input.now || Date.now()) - Number(rc.createdAt || 0));
  const maxAgeMs = durableStaleRenderMaxAgeMs(input.maxAgeMs);
  return !input.settled || (maxAgeMs > 0 && ageMs <= maxAgeMs);
}

function observeStaleRows(session, input = {}) {
  if (!session) return null;
  const now = Number(input.now || Date.now());
  const thresholdMs = Math.max(0, Number(input.thresholdMs ?? DEFAULT_STALE_ROWS_ALARM_MS));
  if (!input.staleRows) {
    session._codexHistoryRowsStaleSince = 0;
    session._codexHistoryRowsStaleAlarmed = false;
    return null;
  }
  if (!session._codexHistoryRowsStaleSince) {
    session._codexHistoryRowsStaleSince = now;
    session._codexHistoryRowsStaleAlarmed = false;
  }
  const staleMs = now - Number(session._codexHistoryRowsStaleSince || now);
  if (thresholdMs > 0 && staleMs >= thresholdMs && !session._codexHistoryRowsStaleAlarmed) {
    session._codexHistoryRowsStaleAlarmed = true;
    return {
      staleMs,
      lookupId: input.lookupId || '',
      count: Number(input.count || 0),
      state: String(input.state || ''),
      cursorLagBytes: Math.max(0, Number(input.cursorLagBytes) || 0),
      pendingEvents: Math.max(0, Number(input.pendingEvents) || 0),
      parserVersion: Math.max(0, Number(input.parserVersion) || 0),
    };
  }
  return null;
}

module.exports = {
  DEFAULT_DURABLE_STALE_RENDER_MS,
  DEFAULT_STALE_ROWS_ALARM_MS,
  selectHistoryLineCap,
  durableStaleRenderMaxAgeMs,
  canReuseDurableHistoryRender,
  observeStaleRows,
};

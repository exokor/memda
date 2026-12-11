'use strict';

const DEFAULT_MAX_AGE_MS = 24 * 60 * 60 * 1000;

function _finiteNonNegative(value, fallback = 0) {
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? number : fallback;
}

// Bare "N ago" wording, reusable anywhere an age needs to read in prose (not just the
// "cached view from" snapshot-freshness label below — e.g. the restore-seed-stale seam text).
function ageLabel(ageMs) {
  const minutes = Math.max(0, Math.floor(ageMs / 60_000));
  if (minutes < 1) return 'moments ago';
  if (minutes < 60) return `${minutes} minute${minutes === 1 ? '' : 's'} ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} hour${hours === 1 ? '' : 's'} ago`;
  const days = Math.floor(hours / 24);
  return `${days} day${days === 1 ? '' : 's'} ago`;
}

function _ageLabel(ageMs) {
  return `cached view from ${ageLabel(ageMs)}`;
}

function durableSnapshotFreshnessDecision(input = {}) {
  const now = _finiteNonNegative(input.now, Date.now());
  const composedAt = _finiteNonNegative(input.composedAt);
  const ageMs = composedAt > 0 ? Math.max(0, now - composedAt) : 0;
  const maxAgeMs = _finiteNonNegative(input.maxAgeMs, DEFAULT_MAX_AGE_MS);
  const rendererVersion = String(input.rendererVersion ?? '');
  const currentRendererVersion = String(input.currentRendererVersion ?? '');
  const versionStale = !!currentRendererVersion && rendererVersion !== currentRendererVersion;
  const ageStale = composedAt <= 0 || ageMs > maxAgeMs;
  const stale = versionStale || ageStale;

  return {
    serve: true,
    stale,
    recompose: stale && input.hasRowStore === true,
    label: stale ? _ageLabel(ageMs) : '',
    ageMs,
    reason: versionStale ? 'renderer-version' : (ageStale ? 'age' : 'current'),
    requestClass: input.focused === true ? 'interactive' : 'service',
  };
}

module.exports = {
  DEFAULT_MAX_AGE_MS,
  durableSnapshotFreshnessDecision,
  ageLabel,
};

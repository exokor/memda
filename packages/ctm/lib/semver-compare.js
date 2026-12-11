'use strict';

// Leaf module: the one semver parse/compare both lib/agent-version-service.js (the updater's
// status row) and lib/codex-harness-qualification.js (the qualified-version table) use.
// It lives here so neither requires the other -- agent-version-service reports the table's
// verdict on every Codex row, and the table orders its rows with this compare, which would
// otherwise be a two-file require cycle (dependency-lint holds cycles at 0).

function normalizeSemver(value) {
  const match = String(value || '').match(/v?(\d+)\.(\d+)\.(\d+)(?:[-+][0-9A-Za-z.-]+)?/);
  if (!match) return null;
  const parts = match.slice(1).map((part) => Number(part));
  if (parts.some((part) => !Number.isFinite(part))) return null;
  return { major: parts[0], minor: parts[1], patch: parts[2], version: `${parts[0]}.${parts[1]}.${parts[2]}` };
}

// -1 / 0 / 1 for a < b / a == b / a > b on major.minor.patch; null when either side is not a version.
function compareSemver(a, b) {
  const left = normalizeSemver(a);
  const right = normalizeSemver(b);
  if (!left || !right) return null;
  for (const key of ['major', 'minor', 'patch']) {
    if (left[key] < right[key]) return -1;
    if (left[key] > right[key]) return 1;
  }
  return 0;
}

module.exports = { normalizeSemver, compareSemver };

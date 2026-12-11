'use strict';

// The validator for the `files` block of the gate's `--selection-out`
// record, used by bin/land.js gateSelectionTelemetry. Moved verbatim out of bin/land.js when a
// fleet-sync merge put land.js past its file-size freeze. Pure; no I/O.

function validatedFileAccounting(files) {
  const count = (value) => Number.isSafeInteger(value) && value >= 0;
  // Contract 2 is a wire schema: the shipped CLI has no dependency on test-only modules.
  const verdicts = ['PASS', 'FAIL', 'FLAKY', 'QUARANTINED', 'SKIPPED', 'CANCELLED', 'CACHED', 'INCONCLUSIVE'];
  if (!files || files.contract !== 2 || files.unit !== 'logical-file' || files.evidence !== 'validated'
    || !count(files.covered) || !files.byVerdict || typeof files.byVerdict !== 'object'
    || Object.keys(files.byVerdict).length !== verdicts.length
    || verdicts.some((key) => !count(files.byVerdict[key]))
    || verdicts.reduce((sum, key) => sum + files.byVerdict[key], 0) !== files.covered) return null;
  if (files.required === null ? files.missing !== null
    : (!count(files.required) || !count(files.missing) || files.missing > files.required
      || files.required - files.missing > files.covered)) return null;
  let cacheDecisions = null;
  if (files.cacheDecisions && typeof files.cacheDecisions === 'object' && !Array.isArray(files.cacheDecisions)) {
    const allowed = ['hit', 'ineligible-tier', 'ineligible-resource', 'quarantine', 'recent-flake',
      'undeclared-input', 'unknown-authority', 'no-entry', 'invalid-evidence', 'unknown',
      'disabled', 'bundle', 'historical-failure', 'historical-pass'];
    const entries = Object.entries(files.cacheDecisions);
    if (entries.every(([key, value]) => allowed.includes(key) && count(value))
      && entries.reduce((sum, [, value]) => sum + value, 0) === files.covered) cacheDecisions = Object.fromEntries(entries);
  }
  return { contract: 2, unit: 'logical-file', evidence: 'validated',
    required: files.required, covered: files.covered, missing: files.missing,
    byVerdict: Object.fromEntries(verdicts.map((key) => [key, files.byVerdict[key]])), cacheDecisions };
}

// Moved verbatim out of bin/land.js when a convergence merge put land.js past its file-size freeze
// again; bin/land.js re-exports it unchanged.
// The shape `job.gate` and the terminal metrics row's `gate` share,
// built from the gate's own `--selection-out` record. A gate that wrote nothing (an older gate, or
// one that could not write) reads as `null` — "unknown", never a row of zeros. `fallbackReason` and
// `intersection` are reserved for later and stay null until then.
function gateSelectionTelemetry(selection) {
  if (!selection || typeof selection !== 'object') return null;
  const finite = (value) => (typeof value === 'number' && Number.isFinite(value) ? value : null);
  return {
    mode: typeof selection.mode === 'string' ? selection.mode : null,
    planBase: typeof selection.planBase === 'string' ? selection.planBase : null,
    files: validatedFileAccounting(selection.files),
    selected: finite(selection.selected),
    executed: finite(selection.executed),
    cached: finite(selection.cached),
    // The cache-miss map is called `missReasons`; tools/test-gate.sh writes it as `uncached`.
    missReasons: selection.uncached && typeof selection.uncached === 'object' ? selection.uncached : null,
    fallbackReason: null,
    intersection: null,
  };
}

module.exports = { validatedFileAccounting, gateSelectionTelemetry };

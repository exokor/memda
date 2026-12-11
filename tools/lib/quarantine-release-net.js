'use strict';
// NET-SURVIVAL for the quarantine release fence.
//
// `tools/quarantine-release-guard.js#checkQuarantineReleaseRange` judges a landed range PER COMMIT, on
// purpose: a quarantine AND its release can both sit inside the range, where a net `from..to` diff is
// empty and the release would be invisible. The per-commit walk alone, though, refuses a range whose
// NET effect releases nothing -- commit k drops a row and a later commit in the SAME range restores it,
// and commit k's removal is read as a release (`quarantine_release_unvalidated`, or a missing
// export/receipt proof for the same row) even though the row is quarantined again at the range tip.
//
// The rule here: a row a commit REMOVES is NOT a release when the same row is present again in that
// ledger at the range tip (`to`). The caller drops those rows from the commit's removal set BEFORE the
// V / export-proof / whole-file-receipt halves read it, so a restored row yields none of them.
//
// IDENTITY is the (file, test) pair the guard already compares removals with
// (`quarantine-release-guard.js#entryKey`), NOT the row's exact bytes: a restored row may differ only in
// JSON formatting, key order, or an edited field (`owner`, `expires`, a note) and is still the SAME
// quarantine. The caller passes both the tip keys and the guard's own `entryKey`, so the two can never
// drift apart.
//
// A row ADDED inside the range and removed later is absent at `to` (it was never restored), so it is NOT
// filtered and is STILL refused. A row removed and never restored is absent at `to` too, and is STILL
// refused. Only a row genuinely back at the tip is dropped.
//
// Pure: no git and no filesystem.
function survivingRemovals(removed, presentKeys, keyOf) {
  const rows = Array.isArray(removed) ? removed : [];
  if (!rows.length) return [];
  const key = typeof keyOf === 'function' ? keyOf : (entry) => `${entry && entry.file}\t${entry && entry.test}`;
  const present = presentKeys instanceof Set ? presentKeys : new Set(presentKeys || []);
  return rows.filter((entry) => !present.has(key(entry)));
}

module.exports = { survivingRemovals };

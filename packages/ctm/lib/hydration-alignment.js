'use strict';

const { registerFlag, boolFlag } = require('./env-flags');

registerFlag('CTM_HYDRATION_FORWARD_DRIFT', {
  kind: 'bool',
  default: true,
  desc: 'Accept verified forward archive-seam drift during terminal hydration.',
  expires: null,
});

// The "alignment probe
// false-positive" case: pure, unit-testable logic backing server.js's
// _probeHydrationAlignment. Kept out of server.js -- which cannot be required as a pure
// module in tests -- so the empty-row / mismatch / first-20-rows edge cases have real
// unit coverage instead of only being exercised indirectly through the full server.
//
// THE DECISION THIS MAKES: at hydration time, is the fresh mirror's replay blob
// (scrollData) the SAME history the archive already has under absolute row L
// (archive.bounds().lastRow)? The math says scrollData's scrollback row 0 has absolute
// identity L, and row i has identity L+i -- but that is a claim about what SHOULD be
// true if nothing moved between the previous shutdown and this restart (a different
// archive dir, a truncated/corrupted archive shard, or a differently-ordered restore can
// all break it). This module answers "does the claim hold?" by comparing text, not by
// trusting the math blindly.

const ANSI_SGR_RE = /\x1b\[[0-9;]*m/g;

// Strip the SGR color/style wrapper serializeRow adds. Same regex tests/headless-term-
// archive-capture.test.js's plainText() helper uses -- reused, not reinvented. Good enough
// for row-identity comparison: two rows with identical TEXT under
// different styling both count as "the same content" here; a genuine mismatch is a text
// difference, which this still catches.
function stripAnsi(text) {
  return String(text || '').replace(ANSI_SGR_RE, '');
}

// scrollData is a SerializeAddon ANSI blob; scrollback rows are separated by \r\n. Returns
// up to `limit` leading row texts (still ANSI-wrapped; callers strip as needed).
function scrollDataRows(scrollData, limit) {
  const text = String(scrollData || '');
  if (!text) return [];
  const rows = text.split('\r\n');
  return typeof limit === 'number' ? rows.slice(0, Math.max(0, limit)) : rows;
}

// archiveRows: the archive's rows starting at L, i.e. archiveRows[0] is archive row L,
// archiveRows[1] is L+1, etc. (the exact shape returned by lib/scrollback-archive-store.js
// `read()`'s `rows` array: `{ r, t, c, a }`).
//
// REVIEW FINDING: the archive holds nothing ABOVE L
// -- rows L+1.. are exactly the never-archived mirror suffix at serialize time -- so
// archiveRows in practice is length 1 (only row L is ever really on disk to compare
// against). A text-only probe can therefore NEVER verify alignment past offset 0: if
// scrollData's row 0 happens to be blank (a common seam shape -- a blank line right where
// the mirror's oldest retained row landed), there is no genuine archived counterpart at any
// later offset to fall back to, and the probe is structurally stuck refusing forever for
// that session, even though the replay is perfectly aligned. This is SAFE (never a false
// positive) but silently defeats the probe for every blank-seam session.
//
// THE FIX: recorded identity beats content guessing. When the durable snapshot itself
// recorded `archiveSeamRow` (the exact absolute row its own row 0 corresponded to, captured
// at serialize time from that same session's `archiveNextAbsRow - 1` -- see server.js's
// `_snapshotSessionScrollbackToFile`), alignment is decided by INDEX identity:
// `recordedSeamRow === archiveLastRow` means row 0 unambiguously IS row L, regardless of
// its content. A non-empty row 0 still gets a belt-and-braces TEXT verify against archive
// row L (disagreement there means recorded index and actual content disagree -- signals
// corruption, refuse rather than trust a suspicious index); a genuinely blank row 0 is
// accepted on the index alone, which is exactly the case the legacy text-only path could
// never resolve.
//
// LEGACY PATH (recordedSeamRow absent -- an older snapshot file predating this field, or a
// clear-suppressed serialize that never had a real archiveNextAbsRow to record): falls back
// to the ORIGINAL text-only scan, unchanged in behavior. Its own limitation is stated
// honestly above: only offset 0 (scrollData row 0 vs archive row L) is EVER genuinely
// comparable -- the "first 20 rows" scan is scanning scrollData for its first non-empty
// row, not scanning a real 20-row-deep archive counterpart (there isn't one) -- so a blank
// row 0 in a legacy file refuses by construction. This is a legacy-file limitation, resolved
// for every newly-written snapshot by recordedSeamRow above, not a bug in this scan.
// Belt-and-braces text verify shared by the exact and forward-drift index-identity
// branches below: a blank row 0 is accepted on index identity alone (never a false
// negative -- see the module doc's "recorded identity beats content guessing"), a
// non-empty row 0 must match the archive's row at the same reference point exactly.
function _seamTextMatches(scrollRows, archiveRows) {
  const scrollRow0 = Array.isArray(scrollRows) && scrollRows.length > 0 ? scrollRows[0] : '';
  const scrollText = stripAnsi(scrollRow0).trim();
  if (scrollText === '') return true;
  const archiveRow0 = Array.isArray(archiveRows) ? archiveRows[0] : null;
  const archiveText = archiveRow0 ? stripAnsi(archiveRow0.a).trim() : '';
  return scrollText === archiveText;
}

// "forward
// drift IS alignment". `recordedSeamRow < archiveLastRow` used to refuse outright
// (`seam-moved`) -- but busy sessions archive thousands of rows/minute, so ANY snapshot
// more than a few seconds stale hit that refusal and fell back to the lossy suppressed
// replay. The snapshot's claim ("scrollData row 0 is absolute archive row
// recordedSeamRow") is still TRUE when the archive has simply grown past it since
// serialize time -- the archive only ever grows monotonically forward (which keeps the
// seam identity durable), so verifying text at archive row recordedSeamRow (not
// at the CURRENT last row L) is exactly as sound as the exact-match case, just at a
// different fixed offset. Safety for the resulting unsuppressed replay rests on the
// store's dedup-by-r contract (lib/scrollback-archive-store.js:736,743 rowsMap.set(row.r,
// ...): re-archiving rows in (recordedSeamRow, L] under their TRUE existing
// indices during the replay is a no-op, not a duplication, PROVIDED the capture's
// absRowBase is rebased to recordedSeamRow + 1 rather than left at the bounds()-derived
// L + 1 (lib/scrollback-archive-capture.js's setForwardDriftSeamRow).
//
// Only backward drift (`recordedSeamRow > archiveLastRow`) stays refused: the archive
// lost or never flushed rows the snapshot itself recorded as already durable -- genuinely
// ambiguous (which rows moved? were any dropped?), so this never guesses.
//
// CTM_HYDRATION_FORWARD_DRIFT !== '0' (default ON in source): flag-off
// reproduces exactly the earlier behavior for a forward-drift snapshot --
// refuse as 'seam-moved' (the original, undifferentiated reason string), never accept.
// The exact-match and backward-drift branches are not gated by this flag; only the
// forward-drift ACCEPT path is.
function decideAlignment({
  recordedSeamRow, archiveLastRow, scrollRows, archiveRows, forwardDriftEnabled,
} = {}) {
  if (!Number.isFinite(archiveLastRow)) {
    return { aligned: false, reason: 'archive-empty', drift: null };
  }

  if (Number.isFinite(recordedSeamRow)) {
    const { drift } = computeSeamDrift(archiveLastRow, recordedSeamRow);

    if (recordedSeamRow > archiveLastRow) {
      // Backward drift: the recorded identity describes rows the archive no longer (or
      // never did) have durably. Refuse rather than guess which rows are actually shared.
      return { aligned: false, reason: 'seam-moved-backward', drift };
    }

    if (recordedSeamRow < archiveLastRow) {
      // Forward drift. The caller has fetched `archiveRows` starting AT
      // recordedSeamRow (not L) for exactly this reason -- archiveRows[0] is the row to
      // compare scrollRows[0] against, same as the exact-match branch below.
      const fwdEnabled = typeof forwardDriftEnabled === 'boolean'
        ? forwardDriftEnabled
        : boolFlag('CTM_HYDRATION_FORWARD_DRIFT', true);
      if (!fwdEnabled) {
        return { aligned: false, reason: 'seam-moved', drift };
      }
      if (!_seamTextMatches(scrollRows, archiveRows)) {
        return { aligned: false, reason: 'seam-text-mismatch', drift };
      }
      return { aligned: true, reason: 'forward-drift', mode: 'forward-drift', offset: 0, drift };
    }

    // recordedSeamRow === archiveLastRow: today's exact-match accept path, unchanged.
    if (!_seamTextMatches(scrollRows, archiveRows)) {
      return { aligned: false, reason: 'seam-text-mismatch', drift };
    }
    return { aligned: true, reason: 'seam-row-match', mode: 'exact', offset: 0, drift };
  }

  // Risk mitigation ("alignment probe false-positive"): an empty first row would
  // trivially "match" any other empty row by coincidence, so this never treats an empty
  // scrollData row as a positive signal -- it scans forward (within the first 20 rows) for
  // the first NON-EMPTY scrollData row and compares only that one, at its matching archive
  // offset. If every one of the first 20 scrollData rows is empty, or there simply aren't
  // any, the probe is inconclusive -- inconclusive must fall back to suppressed, never to
  // "aligned by default".
  if (!Array.isArray(archiveRows) || archiveRows.length === 0) {
    return { aligned: false, reason: 'archive-empty' };
  }
  if (!Array.isArray(scrollRows) || scrollRows.length === 0) {
    return { aligned: false, reason: 'probe-empty' };
  }
  const limit = Math.min(20, scrollRows.length, archiveRows.length);
  for (let i = 0; i < limit; i += 1) {
    const scrollText = stripAnsi(scrollRows[i]).trim();
    if (scrollText === '') continue; // never compare on an empty row -- keep scanning
    const archiveRow = archiveRows[i];
    const archiveText = archiveRow ? stripAnsi(archiveRow.a).trim() : '';
    return scrollText === archiveText
      ? { aligned: true, reason: 'match', offset: i }
      : { aligned: false, reason: 'probe-mismatch' };
  }
  return { aligned: false, reason: 'probe-empty' };
}

// Pure
// helper for the two additive telemetry fields on the restore-hydration-alignment
// diagnostic (server.js ~61414). "Every refusal names its numbers" -- without these,
// forward vs. backward seam drift is unmeasurable except by reconstructing it from
// on-disk index files after the fact. Both null-safe: a missing/non-finite input never
// throws, it just yields drift: null. Does not change aligned/reason/scrollDataBytes/
// archiveLastRow.
function computeSeamDrift(archiveLastRow, recordedSeamRow) {
  const normalizedSeamRow = Number.isFinite(recordedSeamRow) ? recordedSeamRow : null;
  const drift = (Number.isFinite(archiveLastRow) && normalizedSeamRow !== null)
    ? archiveLastRow - normalizedSeamRow
    : null;
  return { recordedSeamRow: normalizedSeamRow, drift };
}

module.exports = { stripAnsi, scrollDataRows, decideAlignment, computeSeamDrift };

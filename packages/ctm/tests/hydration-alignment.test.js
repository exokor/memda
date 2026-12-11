'use strict';

// The "alignment probe
// false-positive" — unit coverage for the PURE decision logic backing server.js's
// _probeHydrationAlignment. server.js itself is not requirable as a pure module (it boots
// a live server), so the empty-row / mismatch / first-20-rows edge cases the risk
// mitigation calls for live here instead, against lib/hydration-alignment.js directly.
//
// REVIEW FINDING (recorded-seam-identity fix, same day): the original text-only probe can
// never verify alignment past offset 0 in practice -- the archive holds nothing above L, so
// a blank scrollData row 0 has no genuine archived counterpart to compare against at any
// later offset, and permanently refuses (safe, but silently defeats the probe for every blank-
// seam session). decideAlignment now takes `recordedSeamRow` -- the durable snapshot's own
// recorded seam index -- and decides by INDEX identity when it is available, falling back
// to the original text-only scan only for legacy files that never recorded one.

const test = require('node:test');
const assert = require('node:assert/strict');

const { stripAnsi, scrollDataRows, decideAlignment, computeSeamDrift } = require('../lib/hydration-alignment');

test('stripAnsi removes only the SGR color/style wrapper, leaving row text intact', () => {
  assert.equal(stripAnsi('\x1b[31mHELLO\x1b[0m'), 'HELLO');
  assert.equal(stripAnsi('plain text, no ansi'), 'plain text, no ansi');
  assert.equal(stripAnsi(''), '');
  assert.equal(stripAnsi(undefined), '');
});

test('scrollDataRows splits on \\r\\n and honors the limit', () => {
  const blob = 'row0\r\nrow1\r\nrow2\r\nrow3';
  assert.deepEqual(scrollDataRows(blob, 2), ['row0', 'row1']);
  assert.deepEqual(scrollDataRows(blob), ['row0', 'row1', 'row2', 'row3']);
  assert.deepEqual(scrollDataRows(''), []);
  assert.deepEqual(scrollDataRows(undefined), []);
});

// ── archive-empty: short-circuits regardless of recordedSeamRow ──────────────────────────

test('decideAlignment: no archive (archiveLastRow not finite) -> archive-empty, never aligned by default', () => {
  const decision = decideAlignment({ archiveLastRow: null, scrollRows: ['anything'], archiveRows: [] });
  assert.equal(decision.aligned, false);
  assert.equal(decision.reason, 'archive-empty');
});

test('decideAlignment: archive-empty wins even when a recordedSeamRow is present', () => {
  const decision = decideAlignment({ recordedSeamRow: 500, archiveLastRow: null, scrollRows: ['x'], archiveRows: [] });
  assert.equal(decision.aligned, false);
  assert.equal(decision.reason, 'archive-empty');
});

// ── INDEX path (recordedSeamRow present) -- the recorded-seam-identity fix ───────────────

test('decideAlignment: recordedSeamRow === archiveLastRow, non-empty row 0 verifies -> aligned via seam-row-match', () => {
  const decision = decideAlignment({
    recordedSeamRow: 500,
    archiveLastRow: 500,
    scrollRows: ['MARK0500', 'MARK0501'],
    archiveRows: [{ r: 500, a: 'MARK0500' }],
  });
  assert.equal(decision.aligned, true);
  assert.equal(decision.reason, 'seam-row-match');
});

test('decideAlignment: recordedSeamRow === archiveLastRow, BLANK row 0 -> aligned by index alone (the case text-only can never resolve)', () => {
  const decision = decideAlignment({
    recordedSeamRow: 500,
    archiveLastRow: 500,
    scrollRows: ['', 'SEED1', 'SEED2'],
    archiveRows: [{ r: 500, a: '' }],
  });
  assert.equal(decision.aligned, true, 'index identity is exact regardless of content -- a blank row 0 is fine');
  assert.equal(decision.reason, 'seam-row-match');
});

test('decideAlignment: recordedSeamRow === archiveLastRow but row-0 TEXT disagrees -> refuse (belt-and-braces, corruption signal)', () => {
  const decision = decideAlignment({
    recordedSeamRow: 500,
    archiveLastRow: 500,
    scrollRows: ['SOMETHING-ELSE'],
    archiveRows: [{ r: 500, a: 'MARK0500' }],
  });
  assert.equal(decision.aligned, false);
  assert.equal(decision.reason, 'seam-text-mismatch');
});

// recordedSeamRow < L is
// now FORWARD DRIFT, not a refusal -- the snapshot's claim ("row 0 is absolute row
// recordedSeamRow") is still true even though the archive grew past it. This renegotiates
// the earlier test that pinned "any inequality refuses" (that test asserted 'seam-moved'
// for exactly this recordedSeamRow=499/archiveLastRow=500 shape); the caller now fetches
// archiveRows starting AT recordedSeamRow (not L), so archiveRows[0] here represents row
// 499, not row 500.
test('decideAlignment: recordedSeamRow < archiveLastRow (forward drift) with text match -> aligned via forward-drift, drift computed', () => {
  const decision = decideAlignment({
    recordedSeamRow: 499,
    archiveLastRow: 500,
    scrollRows: ['MARK0499'],
    archiveRows: [{ r: 499, a: 'MARK0499' }],
  });
  assert.equal(decision.aligned, true);
  assert.equal(decision.mode, 'forward-drift');
  assert.equal(decision.drift, 1);
});

test('decideAlignment: forward drift with a text mismatch at recordedSeamRow -> refuse as seam-text-mismatch, not a silent accept', () => {
  const decision = decideAlignment({
    recordedSeamRow: 499,
    archiveLastRow: 500,
    scrollRows: ['SOMETHING-ELSE'],
    archiveRows: [{ r: 499, a: 'MARK0499' }],
  });
  assert.equal(decision.aligned, false);
  assert.equal(decision.reason, 'seam-text-mismatch');
  assert.equal(decision.drift, 1);
});

test('decideAlignment: forward drift with a BLANK row 0 -> aligned by index alone, same belt-and-braces rule as the exact path', () => {
  const decision = decideAlignment({
    recordedSeamRow: 499,
    archiveLastRow: 500,
    scrollRows: ['', 'NEXT'],
    archiveRows: [{ r: 499, a: '' }],
  });
  assert.equal(decision.aligned, true);
  assert.equal(decision.mode, 'forward-drift');
});

test('decideAlignment: forward drift refuses when CTM_HYDRATION_FORWARD_DRIFT is off, reproducing the old seam-moved refusal', () => {
  const decision = decideAlignment({
    recordedSeamRow: 499,
    archiveLastRow: 500,
    scrollRows: ['MARK0499'],
    archiveRows: [{ r: 499, a: 'MARK0499' }],
    forwardDriftEnabled: false,
  });
  assert.equal(decision.aligned, false);
  assert.equal(decision.reason, 'seam-moved');
  assert.equal(decision.drift, 1);
});

// Only BACKWARD drift (recordedSeamRow > archiveLastRow -- the archive lost or never
// flushed rows the snapshot recorded as durable) stays refused; this is genuinely
// ambiguous, never guessed.
test('decideAlignment: recordedSeamRow > archiveLastRow (backward drift) -> refuse as seam-moved-backward, never guesses', () => {
  const decision = decideAlignment({
    recordedSeamRow: 501,
    archiveLastRow: 500,
    scrollRows: ['MARK0500'],
    archiveRows: [{ r: 500, a: 'MARK0500' }],
  });
  assert.equal(decision.aligned, false);
  assert.equal(decision.reason, 'seam-moved-backward');
  assert.equal(decision.drift, -1);
});

test('decideAlignment: index path ignores content past row 0 -- only offset 0 is verified', () => {
  const decision = decideAlignment({
    recordedSeamRow: 500,
    archiveLastRow: 500,
    scrollRows: ['MARK0500', 'THIS-ROW-IS-NEVER-CHECKED-BY-THE-INDEX-PATH'],
    archiveRows: [{ r: 500, a: 'MARK0500' }],
  });
  assert.equal(decision.aligned, true);
  assert.equal(decision.reason, 'seam-row-match');
});

// FAILABILITY (index path): perturbing the recorded value by +1 must flip a genuinely
// aligned case to refused -- proves the index check is load-bearing, not a no-op that
// always returns aligned when a recordedSeamRow happens to be present.
test('decideAlignment failability: recordedSeamRow perturbed by +1 turns an aligned case into seam-moved', () => {
  const good = decideAlignment({
    recordedSeamRow: 500,
    archiveLastRow: 500,
    scrollRows: ['MARK0500'],
    archiveRows: [{ r: 500, a: 'MARK0500' }],
  });
  assert.equal(good.aligned, true);
  // +1 now pushes recordedSeamRow PAST archiveLastRow -- backward drift, refused as
  // 'seam-moved-backward' (the earlier assertion here was 'seam-moved'; that reason string
  // now only fires on the forward-drift flag-off path).
  const perturbed = decideAlignment({
    recordedSeamRow: 501, // +1
    archiveLastRow: 500,
    scrollRows: ['MARK0500'],
    archiveRows: [{ r: 500, a: 'MARK0500' }],
  });
  assert.equal(perturbed.aligned, false);
  assert.equal(perturbed.reason, 'seam-moved-backward');
});

// ── LEGACY path (recordedSeamRow absent/null) -- original text-only scan, unchanged ──────

test('decideAlignment (legacy): identical first row -> aligned, reports the matching offset', () => {
  const scrollRows = ['MARK0500', 'MARK0501'];
  const archiveRows = [{ r: 500, a: 'MARK0500' }, { r: 501, a: 'MARK0501' }];
  const decision = decideAlignment({ archiveLastRow: 500, scrollRows, archiveRows });
  assert.equal(decision.aligned, true);
  assert.equal(decision.offset, 0);
});

test('decideAlignment (legacy): identical row content under different SGR styling still matches (text-only compare)', () => {
  const scrollRows = ['\x1b[32mMARK0500\x1b[0m'];
  const archiveRows = [{ r: 500, a: '\x1b[1;31mMARK0500\x1b[0m' }];
  const decision = decideAlignment({ archiveLastRow: 500, scrollRows, archiveRows });
  assert.equal(decision.aligned, true);
});

test('decideAlignment (legacy): a genuine text mismatch at row 0 -> misaligned', () => {
  const scrollRows = ['SOMETHING-ELSE'];
  const archiveRows = [{ r: 500, a: 'MARK0500' }];
  const decision = decideAlignment({ archiveLastRow: 500, scrollRows, archiveRows });
  assert.equal(decision.aligned, false);
  assert.equal(decision.reason, 'probe-mismatch');
});

test('decideAlignment (legacy): no archive rows -> archive-empty', () => {
  const decision = decideAlignment({ archiveLastRow: 500, scrollRows: ['anything'], archiveRows: [] });
  assert.equal(decision.aligned, false);
  assert.equal(decision.reason, 'archive-empty');
});

test('decideAlignment (legacy): no scrollData rows -> probe-empty', () => {
  const decision = decideAlignment({ archiveLastRow: 0, scrollRows: [], archiveRows: [{ r: 0, a: 'X' }] });
  assert.equal(decision.aligned, false);
  assert.equal(decision.reason, 'probe-empty');
});

// Risk mitigation: "alignment probe false-positive (identical first-row text by
// coincidence, e.g. empty row). Mitigation: probe compares the serialized ANSI (styled)
// text and requires non-empty; on empty first row, extend the probe to the first non-empty
// row within the first 20, else fall back suppressed." -- this remains the LEGACY behavior;
// the index path above is what actually RESOLVES the blank-row-0 case for new snapshots.
test('decideAlignment (legacy): empty first row never counts as a match -- extends to the first non-empty row within 20', () => {
  const scrollRows = ['', '', 'REAL-CONTENT'];
  const archiveRows = [{ r: 500, a: '' }, { r: 501, a: '' }, { r: 502, a: 'REAL-CONTENT' }];
  const decision = decideAlignment({ archiveLastRow: 502, scrollRows, archiveRows });
  assert.equal(decision.aligned, true, 'the first genuinely non-empty row is compared, at its matching offset');
  assert.equal(decision.offset, 2);
});

test('decideAlignment (legacy): empty rows all the way through the first 20 -> probe-empty, never a false positive', () => {
  const scrollRows = Array.from({ length: 20 }, () => '');
  const archiveRows = Array.from({ length: 20 }, (_, i) => ({ r: 500 + i, a: '' }));
  const decision = decideAlignment({ archiveLastRow: 519, scrollRows, archiveRows });
  assert.equal(decision.aligned, false);
  assert.equal(decision.reason, 'probe-empty',
    'two empty rows must never be treated as a coincidental match -- an empty row proves nothing');
});

// PIN THE LIMITATION HONESTLY: in real production the archive holds nothing above L, so
// archiveRows here is realistically length 1 (only row L exists on disk) -- a blank row 0
// is therefore UNRESOLVABLE by the legacy text-only path no matter how many scrollData rows
// are scanned. This is the exact gap the recordedSeamRow index path (above) fixes for new
// snapshots; legacy files without a recorded seam keep this documented limitation.
test('decideAlignment (legacy): blank row 0 with only row L truly on disk -> refuses, cannot be resolved by text alone', () => {
  const scrollRows = ['', 'SEED1', 'SEED2'];
  const archiveRows = [{ r: 500, a: '' }]; // only row L is ever really archived
  const decision = decideAlignment({ archiveLastRow: 500, scrollRows, archiveRows });
  assert.equal(decision.aligned, false,
    'no genuine archived counterpart exists past offset 0 -- this is a legacy-file limitation, not a bug');
  assert.equal(decision.reason, 'probe-empty');
});

test('decideAlignment (legacy): a non-empty scroll row compared against a genuinely empty archive row at the same offset is a mismatch, not a skip', () => {
  const scrollRows = ['', 'NON-EMPTY'];
  const archiveRows = [{ r: 500, a: '' }, { r: 501, a: '' }];
  const decision = decideAlignment({ archiveLastRow: 501, scrollRows, archiveRows });
  assert.equal(decision.aligned, false);
  assert.equal(decision.reason, 'probe-mismatch',
    'once a non-empty scroll row is found, it is compared for real -- an empty archive counterpart is a genuine mismatch, not another skip');
});

test('decideAlignment (legacy): only scans the first 20 rows -- a match at row 21 is not found', () => {
  const scrollRows = [...Array.from({ length: 20 }, () => ''), 'MATCH-AT-20'];
  const archiveRows = [...Array.from({ length: 20 }, (_, i) => ({ r: 500 + i, a: '' })), { r: 520, a: 'MATCH-AT-20' }];
  const decision = decideAlignment({ archiveLastRow: 520, scrollRows, archiveRows });
  assert.equal(decision.aligned, false, 'the scan is bounded to the first 20 rows');
  assert.equal(decision.reason, 'probe-empty');
});

test('decideAlignment (legacy): an archive row with a missing `a` field is treated as empty, not a crash', () => {
  const scrollRows = ['MARK0500'];
  const archiveRows = [{ r: 500 }];
  const decision = decideAlignment({ archiveLastRow: 500, scrollRows, archiveRows });
  assert.equal(decision.aligned, false);
  assert.equal(decision.reason, 'probe-mismatch');
});

// ── computeSeamDrift -- the restore-hydration-alignment diagnostic's
// additive recordedSeamRow/drift fields (server.js ~61414). "Every refusal names its
// numbers" -- without this, forward vs. backward seam drift is unmeasurable.

test('computeSeamDrift: both finite -> drift is archiveLastRow - recordedSeamRow (forward drift, positive)', () => {
  const result = computeSeamDrift(510, 500);
  assert.equal(result.recordedSeamRow, 500);
  assert.equal(result.drift, 10);
});

test('computeSeamDrift: archiveLastRow behind recordedSeamRow -> negative drift (backward drift is a distinct, distinguishable case)', () => {
  const result = computeSeamDrift(490, 500);
  assert.equal(result.recordedSeamRow, 500);
  assert.equal(result.drift, -10);
});

test('computeSeamDrift: recordedSeamRow null -> drift null, recordedSeamRow surfaced as null (never omitted)', () => {
  const result = computeSeamDrift(500, null);
  assert.equal(result.recordedSeamRow, null);
  assert.equal(result.drift, null);
});

test('computeSeamDrift: recordedSeamRow undefined -> null-safe, never throws', () => {
  const result = computeSeamDrift(500, undefined);
  assert.equal(result.recordedSeamRow, null);
  assert.equal(result.drift, null);
});

test('computeSeamDrift: archiveLastRow non-finite (archive-empty probe outcome) -> drift null even with a recordedSeamRow present', () => {
  const result = computeSeamDrift(null, 500);
  assert.equal(result.recordedSeamRow, 500, 'the recorded seam is still surfaced even when drift cannot be computed');
  assert.equal(result.drift, null);
});

test('computeSeamDrift: no drift when aligned exactly (drift 0 is a real, distinguishable value, not falsy-omitted)', () => {
  const result = computeSeamDrift(500, 500);
  assert.equal(result.recordedSeamRow, 500);
  assert.equal(result.drift, 0);
  assert.notEqual(result.drift, null, 'a genuine zero drift must not collapse into the null "unmeasurable" case');
});

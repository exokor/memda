'use strict';

/*
 * Promotion gate — decides whether a deployment may climb the shadow ladder
 * (sqlite → shadow-pg → shadow-sqlite → postgres). It reads the live parity
 * stats off a ShadowBackend (stats = { compares, mismatches, writeErrors, ... })
 * and a threshold policy. The rule is intentionally conservative: cutover is a
 * one-way door, so default to NOT ready unless the evidence clears the bar.
 *
 * The parity LOG records only divergences; the live STATS provide the
 * denominator (total comparisons), so the gate works off stats.
 */

function promotionVerdict(stats, {
  minCompares = 100,
  maxMismatchRate = 0,
  maxWriteErrors = 0,
  maxRowDrift = 0,
  rowDrift = null,
} = {}) {
  const s = stats || {};
  const compares = s.compares || 0;
  const mismatches = s.mismatches || 0;
  const writeErrors = s.writeErrors || 0;
  const mismatchRate = compares > 0 ? mismatches / compares : 1;
  const driftRows = Array.isArray(rowDrift) ? rowDrift : (Array.isArray(s.rowDrift) ? s.rowDrift : []);
  const driftFailures = driftRows
    .filter((row) => row && row.error == null)
    .map((row) => ({ table: row.table, delta: Number(row.delta) || 0 }))
    .filter((row) => Math.abs(row.delta) > maxRowDrift);

  const reasons = [];
  if (compares < minCompares) reasons.push(`need ${minCompares} comparisons (have ${compares})`);
  if (mismatchRate > maxMismatchRate) reasons.push(`mismatch rate ${mismatchRate.toFixed(4)} > ${maxMismatchRate}`);
  if (writeErrors > maxWriteErrors) reasons.push(`${writeErrors} secondary write errors > ${maxWriteErrors}`);
  if (driftFailures.length) {
    reasons.push(`row drift exceeds ${maxRowDrift}: ${driftFailures.map((row) => `${row.table}=${row.delta}`).join(', ')}`);
  }

  const ready = reasons.length === 0;
  return {
    ready,
    compares,
    mismatches,
    writeErrors,
    mismatchRate,
    rowDrift: driftRows,
    driftFailures,
    reason: ready ? 'parity threshold met — safe to advance' : reasons.join('; '),
  };
}

module.exports = { promotionVerdict };

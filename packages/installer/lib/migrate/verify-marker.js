'use strict';

// The BRAND MARKER, split out of verify.js (which sits at its own file-size cap).
//
// After the value step the engine upserts ONE row into every storefront table shaped
// `settings(key, value[, updated_at])` and `brain_metadata(key, value)`, recording the CURRENT
// lowercase brand spelling under the key `storage_brand`. verify.js re-derives that row
// itself: the migrated DB is expected to carry it, so a missing marker is a `missing_row` mismatch and
// a wrong one a `value` mismatch.
//
// It requires nothing from the migrator, so the check cannot drift with the code that wrote the row.
// `canonical` (verify.js's own value canonicaliser) is INJECTED by the caller rather than copied, so
// there is one implementation of it in the verifier.

const MARKER_TABLES = ['settings', 'brain_metadata'];
const MARKER_KEY = 'storage_brand';
const MASKED = '\u0000not-compared';

// The lowercase brand spelling: the export turns `spellings[11]` into the current brand.
function currentBrandLower(brand) {
  const spellings = brand && brand.current && brand.current.spellings;
  if (!Array.isArray(spellings) || typeof spellings[11] !== 'string' || !spellings[11]) {
    throw new Error('brand.current.spellings[11] (the lowercase brand spelling) is missing');
  }
  return spellings[11];
}

// The expected marker row for a table, or null when the rule does not apply: a table by another
// name, one without `key`/`value`, or one whose primary key is not `key` (refuse to guess).
// `updated_at` — present only in `settings` — is written when the row is upserted, so it is not
// compared for that row alone (its index is masked).
function markerRow({ mappedTable, srcCols, dstCols, srcPkCols, brandLower, canonical }) {
  if (!MARKER_TABLES.includes(mappedTable)) return null;
  if (srcPkCols.length !== 1) return null;
  const pkIdx = srcCols.indexOf(srcPkCols[0]);
  if (pkIdx === -1 || dstCols[pkIdx] !== 'key') return null;
  const keyIdx = dstCols.indexOf('key');
  const valueIdx = dstCols.indexOf('value');
  if (keyIdx === -1 || valueIdx === -1) return null;
  const values = srcCols.map(() => null);
  values[keyIdx] = MARKER_KEY;
  values[valueIdx] = brandLower;
  const columns = new Set();
  const updatedIdx = dstCols.indexOf('updated_at');
  if (updatedIdx !== -1) {
    values[updatedIdx] = MASKED;
    columns.add(updatedIdx);
  }
  return { pkValues: [MARKER_KEY], values, mask: { pkCanonical: canonical([MARKER_KEY]), columns } };
}

module.exports = { MARKER_TABLES, MARKER_KEY, MASKED, currentBrandLower, markerRow };

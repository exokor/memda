'use strict';

// Refuse a source-path switch on a Memda history cutover ledger row that would SHRINK the
// projection. Split out of lib/memda-history-cutover-v2.js (that file's file-size ceiling has
// essentially no headroom) rather than defined inline.
//
// ledgerRow: a `conversation_session_cutover_v2` row (or the shape read from one) — reads
// `source_path`, `import_checkpoint_json`, `verified_source_size`.
// candidate: `{ path, userRows, bytes, truncatedCount }` — the file being considered as the new
// authority; `truncatedCount` is true when the scan hit the 64 MiB cap (lib/memda-transcript.js
// _countUserRowsSync) and so cannot prove it has fewer rows, only fewer bytes.
//
// verified_visible_count counts EVERY projected row (assistant/system/
// activity included — lib/memda-history-cutover-v2.js's _proofRows), while candidate.userRows
// counts only prompts. Comparing them directly refused a real file that simply has fewer
// non-user rows than the stub it replaces (a real case: 800 visible rows vs 350 prompts
// plus far more content). Compare like with like: the ledger's own verified prompt count, stored
// in import_checkpoint_json.promptCount by the same import that set verified_visible_count
// (api-prompts.js reads the same field). Rows written before that field existed have no
// checkpoint, or it fails to parse — 0 prompts verified, so any real candidate clears the bar.
function sourceSwitchAllowed(ledgerRow, candidate) {
  let fromRows = 0;
  try {
    const checkpoint = JSON.parse(ledgerRow?.import_checkpoint_json || '{}');
    fromRows = Number(checkpoint?.promptCount || 0);
  } catch { fromRows = 0; /* expected: legacy rows have no checkpoint, or it predates promptCount */ }
  const toRows = Number(candidate?.userRows || 0);
  const fromBytes = Number(ledgerRow?.verified_source_size || 0);
  const toBytes = Number(candidate?.bytes || 0);
  const truncated = candidate?.truncatedCount === true;
  if (candidate?.path === ledgerRow?.source_path) return { ok: false, reason: 'same_path' };
  // A truncated candidate count cannot prove it has fewer prompts than the ledger — it may
  // simply not have finished counting past the scan cap. Fall back to bytes only.
  if (!truncated && toRows < fromRows) {
    return {
      ok: false, reason: 'shrinks_rows', fromRows, toRows, fromBytes, toBytes,
    };
  }
  if (toBytes < fromBytes) {
    return {
      ok: false, reason: 'shrinks_bytes', fromRows, toRows, fromBytes, toBytes,
    };
  }
  return { ok: true };
}

module.exports = { sourceSwitchAllowed };

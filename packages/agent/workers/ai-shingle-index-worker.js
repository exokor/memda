'use strict';

// The AI-paste shingle index is
// built HERE, in a worker thread, so Memda's main thread never pays the 8.25-250 s synchronous read
// of CTM's conversation store that used to run inline in lib/ai-shingle-index.js.
// One worker builds ONE source (`finals` | `payloads`) and exits.
//
// The shingle definition, sampling and ceiling are the SAME CODE the main thread uses -- required
// from ../lib/ai-shingle-index -- so the two sides can never drift. The result is a sorted,
// duplicate-free Float64Array, transferred back without a copy.

require('@memda/shared/network/external-network-guard').armExternalNetworkGuardFromEnv();

const { parentPort, workerData } = require('node:worker_threads');
// The one shingle vocabulary: the worker and `overlap()` must hash and sample identically.
const {
  sampledShingles, DEFAULT_N, DEFAULT_MAX_ROWS, MAX_SHINGLES,
} = require('../lib/ai-shingle-index');

function finiteInt(value, fallback, min) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.max(min, Math.trunc(n)) : fallback;
}

/** Read one source, dedup its sampled shingles, and return them ascending as a Float64Array. */
function buildSortedHashes() {
  const {
    dbPath, source = 'finals', sinceMs = 0,
    n = DEFAULT_N, maxRows = DEFAULT_MAX_ROWS, maxShingles = MAX_SHINGLES,
  } = workerData || {};
  const width = finiteInt(n, DEFAULT_N, 1);
  const rowCap = finiteInt(maxRows, DEFAULT_MAX_ROWS, 0);
  const shingleCap = finiteInt(maxShingles, MAX_SHINGLES, 1);
  const since = Number.isFinite(Number(sinceMs)) ? Number(sinceMs) : 0;

  // Opened only here, read-only, and never written: a missing/locked store surfaces as an error the
  // parent reports and keeps its previous index.
  const Database = require('better-sqlite3');
  const db = new Database(dbPath, { readonly: true, fileMustExist: true });
  const shingles = new Set();
  let rows = 0;
  let truncated = false;
  let highWaterMs = since;
  try {
    // A delta reads only rows newer than the high-water mark; a full build reads from 0 (or the
    // caller's window floor). Newest first, so the shingle cap drops the oldest (as it did inline).
    const stmt = source === 'payloads'
      ? db.prepare(
        `SELECT text, created_at_ms FROM agent_doc_write_payloads
          WHERE created_at_ms > ? ORDER BY created_at_ms DESC LIMIT ?`,
      )
      : db.prepare(
        `SELECT text, created_at_ms FROM conversation_text_items_v2
          WHERE kind = 'assistant_final' AND created_at_ms > ? ORDER BY created_at_ms DESC LIMIT ?`,
      );
    for (const row of stmt.iterate(since, rowCap)) {
      for (const hash of sampledShingles(row?.text, width)) shingles.add(hash);
      rows += 1;
      const at = Number(row?.created_at_ms);
      if (Number.isFinite(at) && at > highWaterMs) highWaterMs = at;
      if (shingles.size >= shingleCap) { truncated = true; break; } // newest first: the cap drops the oldest
    }
  } finally {
    try { db.close(); } catch { /* expected: closing a handle after a read error, or one that never opened */ }
  }

  // A typed-array sort is numeric (unlike Array#sort); the Set already removed duplicates.
  const hashes = Float64Array.from(shingles).sort();
  return { hashes, highWaterMs, rows, truncated };
}

try {
  const result = buildSortedHashes();
  parentPort.postMessage(
    { ok: true, hashes: result.hashes, highWaterMs: result.highWaterMs, rows: result.rows, truncated: result.truncated },
    [result.hashes.buffer],
  );
} catch (error) {
  // REPORT: the main thread keeps its previous index and logs once; a one-shot worker cannot retry.
  parentPort.postMessage({
    ok: false,
    code: String(error?.code || 'AI_SHINGLE_INDEX_WORKER_FAILED'),
    message: String(error?.message || error),
  });
}

module.exports = { buildSortedHashes };

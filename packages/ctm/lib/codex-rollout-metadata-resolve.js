'use strict';

// Resolves codex rollout metadata for the
// `pending` entries session-utils.js's pushCodexSessionFilesAsync already pushed (filename-
// derived ids/paths), in <=64-path chunks, via the caller-supplied codexRolloutMetadataBatch.
// Kept out of session-utils.js itself (lint/file-size-baseline.json has zero headroom there).

const path = require('path');

const CODEX_ROLLOUT_METADATA_BATCH_CHUNK = 64;

function markCodexMetadataDegraded(results) {
  Object.defineProperty(results, 'codexMetadataDegraded', { value: true, enumerable: false, configurable: true });
}

// Mutates `results[startIndex..]` in place with real ids/cwds where the batch resolved them.
// No fn, or a fn returning null for a chunk (pool unavailable) => that chunk's rows keep their
// filename-derived id/dirname, and the results array is marked codexMetadataDegraded.
async function resolveCodexRolloutMetadataForPending(results, startIndex, pending, codexRolloutMetadataBatch) {
  if (typeof codexRolloutMetadataBatch !== 'function') { markCodexMetadataDegraded(results); return; }
  let degraded = false;
  for (let i = 0; i < pending.length; i += CODEX_ROLLOUT_METADATA_BATCH_CHUNK) {
    const chunk = pending.slice(i, i + CODEX_ROLLOUT_METADATA_BATCH_CHUNK);
    let metaMap;
    try { metaMap = await codexRolloutMetadataBatch(chunk.map((c) => c.filePath)); } catch { metaMap = null; }
    if (!metaMap) { degraded = true; continue; }
    for (let j = 0; j < chunk.length; j++) {
      const { filePath, sessionIdFromName } = chunk[j];
      const meta = metaMap.get ? metaMap.get(filePath) : metaMap[filePath];
      const row = results[startIndex + i + j];
      if (row) { row.sessionId = meta?.id || sessionIdFromName; row.projectPath = meta?.cwd || path.dirname(filePath); }
    }
  }
  if (degraded) markCodexMetadataDegraded(results);
}

module.exports = { resolveCodexRolloutMetadataForPending, markCodexMetadataDegraded };

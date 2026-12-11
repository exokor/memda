'use strict';

// Checkpoint-copy size caps for the Memda incremental-import fold
// (lib/memda-ctm-history.js). Extracted from that (size-frozen) module.
//
// db-owner OOM fix: a live heap snapshot showed the resumable
// checkpoint dominated by 64 copies of a pathological multi-MB message
// .content. These helpers bound what gets written into (or re-read from)
// `fold.recentMessages` — never the live state the DB commit is computed from.

const { boolFlag, intFlag } = require('./env-flags');

function checkpointTextCapEnabled() {
  return boolFlag('CTM_MEMDA_CHECKPOINT_TEXT_CAP', true);
}

function checkpointTextCapBytes() {
  return Math.max(1024, intFlag('CTM_MEMDA_CHECKPOINT_TEXT_CAP_BYTES', 65536) || 65536);
}

// Byte-safe truncation (mirrors memda-ctm-history's `_capSegmentText` idiom, but bounds
// UTF-8 BYTES rather than chars since the pathological payloads here are raw
// file/tool dumps that can be almost entirely multi-byte).
function capCheckpointText(text, capBytes) {
  const s = String(text || '');
  if (Buffer.byteLength(s, 'utf8') <= capBytes) return s;
  let end = Math.min(s.length, capBytes);
  while (end > 0 && Buffer.byteLength(s.slice(0, end), 'utf8') > capBytes) end -= 64;
  return `${s.slice(0, Math.max(0, end))}\n…[checkpoint-truncated]`;
}

// Cap the oversized field(s) of ONE `recentMessages` entry in place.
//
// Permission-card messages (identified by `metadata.permission`) are exempt:
// they are the one class of retained message that gets MUTATED after restore
// (status flips pending -> resolved/expired in the `permission_resolved` /
// `_expirePendingPermissionCards` fold) and, purely from that mutation,
// gets re-emitted as a `changed` row on a LATER delta (see the
// `priorPermissions` diff in `foldMemdaIncrementalDelta`). If we truncated
// its content here, that later re-emission would silently overwrite an
// already-committed FULL row with a capped copy. Every other retained
// message is a closed, already-committed row kept only so the NEXT delta can
// compare-by-identity (`_memdaCheckpointMessageKey`) — trimming its
// checkpoint copy never reaches session_message_rows because `changed`/
// `projected` (the actual DB commit for THIS delta) are computed from the
// live, uncapped `state.messages` BEFORE this function ever runs; capping
// only bounds what gets written into `fold.recentMessages` for the NEXT
// resume.
// Cap every field of `obj` that exceeds `capBytes`, in place, except keys in `excludeKeys`.
// Oversized strings are byte-safe-truncated with a visible marker (`capCheckpointText`);
// oversized non-string values become an empty array (arrays) or a
// `{ checkpointFieldTruncated: true, originalBytes }` stub (objects) — the exact bytes are
// gone from the checkpoint copy, but that copy exists only for next-chunk identity
// comparison / resume state, never as the source of a durable DB row (see the callers'
// safety arguments). Returns true if anything was truncated. Shared by
// `capCheckpointMessage`'s per-field message-body loop and `capPendingFoldEntry`'s
// pending-array-entry loop below — one truncation policy for every retained-but-not-live
// checkpoint field, whatever container it lives in.
function _capOversizedFields(obj, capBytes, excludeKeys) {
  let truncated = false;
  for (const [key, value] of Object.entries(obj)) {
    if (excludeKeys.has(key)) continue;
    if (value == null) continue;
    if (typeof value === 'string') {
      const capped = capCheckpointText(value, capBytes);
      if (capped !== value) { obj[key] = capped; truncated = true; }
      continue;
    }
    const bytes = Buffer.byteLength(JSON.stringify(value) || '', 'utf8');
    if (bytes <= capBytes) continue;
    obj[key] = Array.isArray(value) ? [] : { checkpointFieldTruncated: true, originalBytes: bytes };
    truncated = true;
  }
  return truncated;
}

function capCheckpointMessage(message, capBytes) {
  if (!message || typeof message !== 'object') return message;
  if (message.metadata && message.metadata.permission) return message;
  let truncated = false;
  if (typeof message.content === 'string') {
    const capped = capCheckpointText(message.content, capBytes);
    if (capped !== message.content) { message.content = capped; truncated = true; }
  }
  if (typeof message.text === 'string') {
    const capped = capCheckpointText(message.text, capBytes);
    if (capped !== message.text) { message.text = capped; truncated = true; }
  }
  // Giant NON-TEXT payloads: retained checkpoint copies
  // can carry megabytes in fields the content/text caps above never touch — a context_snapshot
  // row keeps its whole snapshot under metadata.contextSnapshot and
  // activity-log messages keep raw tool outputs under a top-level `toolCalls` array (observed
  // 540,948 bytes). Two such retained messages alone exceed memda-history-cutover-v2's 1 MiB
  // checkpoint envelope and wedge the import (checkpoint_too_large_stuck). Bound EVERY
  // oversized field of the retained copy, whatever its name. Same safety argument as the text
  // cap (see the function comment): the retained checkpoint copy exists only for next-chunk
  // identity comparison — the durable DB row was committed from live, uncapped state BEFORE
  // this cap ever runs.
  if (_capOversizedFields(message, capBytes, new Set(['content', 'text', 'metadata']))) truncated = true;
  const metadata = message.metadata;
  if (metadata && typeof metadata === 'object') {
    let copied = false;
    for (const [key, value] of Object.entries(metadata)) {
      if (value == null) continue;
      const bytes = Buffer.byteLength(JSON.stringify(value) || '', 'utf8');
      if (bytes <= capBytes) continue;
      if (!copied) { message.metadata = Object.assign({}, metadata); copied = true; }
      message.metadata[key] = typeof value === 'string'
        ? capCheckpointText(value, capBytes)
        : { checkpointMetadataTruncated: true, originalBytes: bytes };
      truncated = true;
    }
  }
  if (truncated) message.metadata = Object.assign({}, message.metadata, { checkpointTextTruncated: true });
  return message;
}

// `fold.pendingToolCalls` / `pendingTurnSegments` / `pendingProviderAttempts` are the checkpoint's
// OTHER retained-array family, rehydrated verbatim by `_memdaCheckpointFold`
// (lib/memda-ctm-history.js) every resume — unlike `recentMessages` (bounded above since the
// db-owner OOM fix), nothing capped these until now. A single pending tool call's `output` field
// (or `result`/`input`/`args`; the field name doesn't matter — every oversized field is bounded,
// same as `capCheckpointMessage`) can alone exceed the 1 MiB durable checkpoint envelope when its
// closing turn boundary lies beyond the current read window, producing an oversized next checkpoint
// and a permanent `checkpoint_too_large_stuck` wedge
// (correctly stops growth from re-arming the retry, which is what makes the stuck state
// permanent without this cap). No permission-card-style exemption applies here: unlike a
// permission card, a pending tool call/segment/provider-attempt is never mutated in place after
// a resume, so there is no later re-emission this cap could clobber.
//
// Accepted trade-off (documented, not merely implied): the durable ROW eventually
// committed for the delta that closes a turn whose tool result STRADDLED a checkpoint boundary
// carries the CAPPED output plus `outputTruncated: true`, not the original bytes — because by the
// time that delta runs, the only copy of the result left is the one this cap already bounded on
// the PRIOR pass. A result that opens and closes within the SAME window is still committed full
// text (computed from live, uncapped fold state before this cap ever runs — identical guarantee
// to `capCheckpointMessage`'s recentMessages).
function capPendingFoldEntry(entry, capBytes) {
  if (!entry || typeof entry !== 'object') return entry;
  if (_capOversizedFields(entry, capBytes, new Set(['outputTruncated']))) {
    entry.outputTruncated = true;
  }
  return entry;
}

function capPendingFoldEntries(list, capBytes) {
  if (!Array.isArray(list)) return list;
  for (const entry of list) capPendingFoldEntry(entry, capBytes);
  return list;
}

module.exports = {
  checkpointTextCapEnabled,
  checkpointTextCapBytes,
  capCheckpointText,
  capCheckpointMessage,
  capPendingFoldEntry,
  capPendingFoldEntries,
};

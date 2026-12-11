'use strict';

// Pure JSONL message-metadata helpers extracted VERBATIM from
// lib/jsonl-conversation-parser.js. Both functions are dependency-free
// (builtins only) so the parser can keep its own size ceiling while
// re-exporting the same behavior via a destructured require.

// Usage fields worth persisting on assistant messages (token chips).
function _usageMetadata(usage) {
  if (!usage || typeof usage !== 'object') return null;
  const out = {};
  for (const key of ['input_tokens', 'output_tokens', 'cache_creation_input_tokens', 'cache_read_input_tokens']) {
    const value = Number(usage[key]);
    if (Number.isFinite(value) && value >= 0) out[key] = value;
  }
  return Object.keys(out).length ? out : null;
}

// Normalize an EXPLICIT opts.subagentInfo (the reader's provenance assertion) into the same shape as
// the sidecar reader, WITHOUT touching the filesystem. Every field is bounded; a missing field falls
// back to the empty string so the emitted metadata.subagent shape is identical to the sidecar path.
function _normalizeExplicitSubagentInfo(info) {
  if (!info || typeof info !== 'object') info = {};
  const str = (value, cap) => (typeof value === 'string' ? value.slice(0, cap) : '');
  return {
    id: str(info.id, 256),
    agentType: str(info.agentType, 256),
    description: str(info.description, 512),
    parentToolUseId: str(info.parentToolUseId, 256),
  };
}

module.exports = {
  _usageMetadata,
  _normalizeExplicitSubagentInfo,
};

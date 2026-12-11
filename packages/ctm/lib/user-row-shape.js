'use strict';

// One shape for a Claude user-role row, shared by the durable parser and the live stream lane:
// the same classifier verdict, the same
// stored kind and the same visible text on both, so an open tab and a reload agree.
const { classifyUserProvenance, userRowKind, SYSTEM_REMINDER_RE } = require('@memda/shared/conversation-provenance');
const { boundedGlobalReplace, boundedTrim } = require('./regex-scan-bound');

/**
 * @param {object} entry  raw Claude JSONL record (type 'user')
 * @param {string} text   its extracted visible text (non-empty)
 * @returns {null | { kind: 'user_prompt'|'context_note', provenance: string, reason: string,
 *                    from: string|null, text: string }}
 *   null = not a conversation row (a bare <system-reminder> block).
 */
function claudeUserRowShape(entry, text) {
  const prov = classifyUserProvenance({ provider: 'claude', entry, text });
  if (prov.reason === 'system_reminder_only') return null;
  const cleaned = boundedTrim(boundedGlobalReplace(text, SYSTEM_REMINDER_RE, ''));
  return { kind: userRowKind(prov.provenance), provenance: prov.provenance, reason: prov.reason, from: prov.from, text: cleaned || text };
}

module.exports = { claudeUserRowShape };

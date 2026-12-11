'use strict';

// The CTM turn gate. Every Claude/Codex prompt currently gets automatic Memda memory through
// the broker (`lib/agent-memory-broker.js#runPrepare`), but most of those injections land on turns
// no human wrote — harness-generated task-notification completions, local command echoes, compaction
// summaries, interrupted markers and generic harness context — where most of the recalled notes are
// noise. This module is a PURE rule: classify the bounded query with the EXISTING provenance
// classifier (never a second detector) and skip recall on a machine turn.
//
// The ONE exception: a Stop-hook `task_notification` can carry a CTM PEER delivery —
// `[program …] N update` work messages and `[session asks] N message` batches are typed into the
// terminal by CTM, so the provider stamps them on a notification row. Those carry NEW work, so they
// recall. The two peer-delivery markers are NOT re-derived here: `packages/shared/conversation-provenance.js`
// owns them and exports `hasPeerDeliveryMarker`, the same "one truth" rule the classifier's own
// envelopes follow.
//
// `memoryTurnGate` is deliberately pure — no fs, no db, no network, no clock — so the whole gate
// table is unit-testable with no fixture and no I/O.

const { classifyUserProvenance, hasPeerDeliveryMarker } = require('@memda/shared/conversation-provenance');
const { boolFlag, registerFlag } = require('./env-flags');

// The provenance buckets that are NOT a human/peer turn: recall is skipped for every one of them.
// `human`, `peer`, `skill_load` and `subagent` are absent on purpose and continue. A NEW
// provenance class added to packages/shared/conversation-provenance.js#PROVENANCE does NOT silently recall —
// the gate-table test iterates PROVENANCE and fails on a class this set neither skips nor names.
const SKIP_PROVENANCE = Object.freeze(new Set([
  'task_notification', 'local_command', 'compaction', 'interrupted', 'harness_context',
]));

// Default ON in source. Off (`CTM_MEMORY_TURN_GATE=0`, or false/no/off through the canonical
// accessor) is today's path — every turn recalls exactly as it did before. Declared through the
// ONE shared typed registry (lib/env-flags.js), never a raw process.env read.
registerFlag('CTM_MEMORY_TURN_GATE', {
  kind: 'bool',
  default: true,
  desc: 'Skip automatic memory recall on harness/machine turns -- task_notification, local_command, compaction, interrupted and harness_context -- EXCEPT a task_notification carrying a CTM peer-delivery marker (a program update or session ask). Default ON; 0 restores the previous path.',
});

function memoryTurnGateEnabled() {
  return boolFlag('CTM_MEMORY_TURN_GATE', true);
}

/**
 * The pure turn gate.
 *
 * @param {string} text   the bounded query the broker will send (<= MAX_QUERY_CHARS)
 * @param {string} client the trusted identity's client ('claude' | 'codex' | 'opencode' | ...)
 * @returns {{ recall: boolean, provenance: string, reason: 'machine_turn'|null }}
 */
function memoryTurnGate(text, client) {
  const raw = typeof text === 'string' ? text : '';
  const { provenance } = classifyUserProvenance({ provider: client, text: raw });
  if (!SKIP_PROVENANCE.has(provenance)) return { recall: true, provenance, reason: null };
  // Exception: a Stop-hook notification carrying a CTM peer delivery holds new work, so it
  // recalls. Only a task_notification can carry one (the other skipped classes are never peer).
  if (provenance === 'task_notification' && hasPeerDeliveryMarker(raw)) {
    return { recall: true, provenance, reason: null };
  }
  return { recall: false, provenance, reason: 'machine_turn' };
}

module.exports = { memoryTurnGate, memoryTurnGateEnabled, SKIP_PROVENANCE };

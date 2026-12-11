'use strict';

// Delegation edges. A DELEGATION EDGE is
// one ACCEPTED `memda_delegate_implementation` / `memda_resume_worker` MCP call a LEAD
// transcript made: it names the worker CTM session (and which generation of it) the lead
// launched, so a later read side can attribute the worker's own calls back to the lead prompt
// that ran under. Pure: no fs, no DB, no network -- the caller owns the read loop and the
// JSON.parse of the line, exactly like the two parsers that use this.
//
// Two call bases reach the same result TEXT here and nowhere else:
//   * Codex writes the whole tool item on one `event_msg/item_completed` line
//     (`payload.item.result.content[].text`);
//   * Claude writes the `tool_use` on an assistant line and the `tool_result` on a LATER user
//     line, so the text is rebuilt by claude-parse.js and handed over as a string.
// Nothing here reads the transcript; the modules that do call `parseDelegationResult` with the
// tool family they resolved from the call's own name.

// The MCP tool names that launch a worker, mapped to the stored `tool` fact. A Map (never an
// object literal): a tool literally named `constructor` or `toString` must resolve to "not a
// delegation", never to a prototype member.
const DELEGATION_TOOLS = new Map([
  ['memda_delegate_implementation', 'delegate'],
  ['memda_resume_worker', 'resume'],
]);

// Claude Code spells an MCP tool `mcp__<server>__<tool>`; the Memda server is `memda`.
const CLAUDE_PREFIX = 'mcp__memda__';

// A result text is a bounded JSON.parse: a pathological or truncated tool result (the transport
// deadline text is not JSON at all) must never be parsed without a ceiling. 64 KiB is the same
// budget every other persisted transcript text uses.
const MAX_RESULT_TEXT = 64 * 1024;

// A CTM session id is a UUID: the worker the lead launched is a session, and only a UUID is one.
const CTM_SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * The delegation edge a tool result TEXT proves, or null when it proves none.
 *
 * @param {'delegate'|'resume'} tool the resolved tool family (DELEGATION_TOOLS value)
 * @param {unknown} text the tool result text (a string, or anything else -> no edge)
 * @returns {{worker_ctm_session_id: string, generation: number}|null}
 */
function parseDelegationResult(tool, text) {
  if (typeof text !== 'string' || text === '') return null;
  if (text.length > MAX_RESULT_TEXT) return null;
  let obj = null;
  try {
    obj = JSON.parse(text);
  } catch (err) {
    return null; /* expected: non-JSON tool error text (a transport deadline or refusal message, not a result) */
  }
  if (!obj || typeof obj !== 'object') return null;
  // The id is coerced before the shape test (a numeric or otherwise-spelled id is not silently
  // accepted: `String(...)` of a non-UUID cannot match) and stored LOWERCASE, the one spelling
  // every other session id in the ledger uses.
  const workerCtmSessionId = String(obj.ctm_session_id).toLowerCase();
  if (!CTM_SESSION_ID.test(workerCtmSessionId)) return null;
  // The generation of the launched worker. A `delegate` ALWAYS creates generation 1, and results
  // written by older releases carry the session id with no `generation` key at all (real ledgers
  // hold results shaped that way), so an ABSENT generation resolves to 1 for
  // `delegate` rather than dropping a real edge. The default is only for ABSENCE: a present but
  // invalid value (null, "1", 0, 1.5) is refused, never repaired. `resume` names an EXISTING
  // generation and must carry a positive integer.
  let generation = obj.generation;
  if (generation === undefined && tool === 'delegate') generation = 1;
  if (!Number.isInteger(generation) || generation < 1) return null;
  // An edge is an ACCEPTED delegation. `resume` states acceptance explicitly (`accepted: true`)
  // and is refused without it; `delegate` is accepted unless it says otherwise (`accepted:
  // false`), because an older result may carry no flag at all and its edge is still real.
  if (tool === 'resume' && obj.accepted !== true) return null;
  if (tool === 'delegate' && obj.accepted === false) return null;
  return { worker_ctm_session_id: workerCtmSessionId, generation };
}

module.exports = { DELEGATION_TOOLS, CLAUDE_PREFIX, MAX_RESULT_TEXT, parseDelegationResult };

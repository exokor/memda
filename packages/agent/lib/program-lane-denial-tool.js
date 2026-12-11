'use strict';

// The EM's
// refusal-answer door as ONE MCP tool. The product rule it enforces is the reason the door exists:
// approval decisions belong on the EM / SA session, never by sending the owner into a TL session to
// approve directly. The description below carries that rule in its own words, and the pin
// tests-integration/mcp-contract.test/init/02.js holds it.
//
// WHY IT LIVES HERE. program-tools.js is at its file-size ceiling, so — exactly as
// lib/program-grant-tools.js does for the owner-grant family — this module carries the declaration
// (name, description, schema), the four hint table entries and the handler, and program-tools.js
// spreads the tables into its own (TOOLS / ANNOTATIONS / OUTPUT_SCHEMAS / PROGRAM_TOOL_EXECUTORS /
// TOOL_NAMES). One source per table, and mcp-server.js's ONE dispatch row is untouched.
//
// WHAT CTM OWNS. Nothing here decides anything: CTM resolves the caller's EM membership, checks the
// refusal is STILL open and belongs to the lane the caller named, mints the one-shot allowance (or
// opens the owner question for an owner-tier refusal) and delivers the lane message
// (`POST /api/programs/mine/lane-denial`, packages/ctm/lib/program/lane-denial-door.js). This handler
// shapes the arguments and carries the caller identity; CTM's answer — including a typed refusal — is
// relayed verbatim by memory/ctm-context-client.js.
//
// THE CALLER IDENTITY IS THE PROXY'S, NEVER AN ARGUMENT (the grant tools' rule): the name below is in
// llm/worker-mcp-routing.js#PROGRAM_CALLER_TOOLS, so the stdio proxy injects the caller's CTM session
// id as `parent_agent_session_id`. A caller-supplied `session` is deliberately not honoured — on this
// door "whose session is this?" decides `not_em`.

const TOOLS = Object.freeze([
  {
    // The description ships verbatim.
    name: 'memda_program_lane_denial',
    description: 'EM only. Answer one lane tool call that a permission check refused (the lane.denial lines on your board). allow lets the lane run that exact call once; relaunch restarts a lane whose auto-mode check was lost; owner-tier calls become one owner question you own. Never send the owner to the lane\'s session.',
    inputSchema: {
      type: 'object',
      properties: {
        ticket_id: { type: 'string', description: 'The lane ticket the refused call belongs to' },
        denial_id: { type: 'string', description: 'The `den:…` id the lane.denial line names — CTM re-reads the open refusal and refuses denial_not_open once it is answered' },
        decision: { type: 'string', enum: ['allow', 'deny', 'relaunch'], description: 'allow lets the lane run that exact call ONCE; deny refuses it; relaunch restarts a lane whose auto-mode check was lost (only for a no-verdict refusal)' },
        note: { type: 'string', maxLength: 2000, description: 'Optional — on a deny, the note is passed to the lane as one lane message' },
        timeout_ms: { type: 'number', description: 'CTM call timeout (default 30000)' },
      },
      required: ['ticket_id', 'denial_id', 'decision'],
    },
  },
]);

// The same four hints every other core tool carries. The door settles ONE open refusal —
// a second call on the same id refuses `denial_not_open` — so a retry is safe to describe, exactly like
// the approval door it sits beside; and it kills nothing: an allowance authorises one call, a relaunch
// is the existing lane-resume path.
const ANNOTATIONS = Object.freeze({
  memda_program_lane_denial: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
});

// CTM owns the answer body ({ok, ticket_id, denial_id, state, event_id} / {…, state:'owner_asked',
// question_id} / a typed refusal), so this stays an open object rather than a second, drifting copy of
// that shape — the same rule the grant tables follow.
const OUTPUT_SCHEMAS = Object.freeze({
  memda_program_lane_denial: { type: 'object', additionalProperties: true },
});

const TOOL_NAMES = Object.freeze(['memda_program_lane_denial']);

/**
 * POST /api/programs/mine/lane-denial (EM only). The denial id names the caller's own program,
 * like lane-approval and lane-key above it; every optional field rides the body only when supplied, so a
 * bare `{ticket_id, denial_id, decision}` call posts exactly that. CTM's own refusals (invalid_request |
 * lane_unknown | not_em | denial_not_open | denial_not_in_lane | relaunch_not_applicable |
 * owner_question_failed) are relayed verbatim by programPost.
 */
async function executeProgramLaneDenial(ctmContextClient, args = {}, context = {}) {
  return ctmContextClient.programLaneDenial({
    callerSessionId: callerSessionOrThrow(args, context),
    ticketId: requiredString(args, 'ticket_id'),
    denialId: requiredString(args, 'denial_id'),
    decision: requiredString(args, 'decision'),
    note: optionalString(args, 'note'),
    timeoutMs: Number(args.timeout_ms) || 30000,
  });
}

/** The caller's CTM session id: the proxy-injected value, then the transport context (program-tools' rule). */
function callerSessionOrThrow(args, context) {
  for (const value of [args && args.parent_agent_session_id, context && context.parentAgentSessionId, context && context.ctmSessionId]) {
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  // REPORT-worthy by construction: without an identity CTM would answer `not_em` for every refusal, so
  // the tool says why instead of sending a blank header the EM would misread as a refusal of its answer.
  const err = new Error('caller_unresolved: no CTM session identity for this caller; the lane-denial door needs the proxy-injected caller session id');
  err.code = 'caller_unresolved';
  throw err;
}

/** A required string argument, trimmed; throws the same `<key>_required` class as the other program tools. */
function requiredString(args, key) {
  const value = args && args[key];
  if (typeof value === 'string' && value.trim()) return value.trim();
  const err = new Error(`${key} is required`);
  err.code = `${key}_required`;
  throw err;
}

/** An optional string argument: absent stays absent, so the posted body is byte-identical. */
function optionalString(args, key) {
  const value = args && args[key];
  return typeof value === 'string' && value ? value : undefined;
}

// The ONE executor row program-tools.js folds into PROGRAM_TOOL_EXECUTORS, so mcp-server.js's frozen
// dispatch row never learns this tool's name.
const LANE_DENIAL_TOOL_EXECUTORS = Object.freeze({
  memda_program_lane_denial: executeProgramLaneDenial,
});

module.exports = {
  TOOLS,
  ANNOTATIONS,
  OUTPUT_SCHEMAS,
  TOOL_NAMES,
  LANE_DENIAL_TOOL_EXECUTORS,
  executeProgramLaneDenial,
};

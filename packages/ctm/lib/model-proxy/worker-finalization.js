'use strict';

// Two pure helpers. Nothing here performs I/O, decides
// a stop, or talks to a face.
//
// applyWorkerFinalization(body, face) returns a NEW request object that asks the model for one
// bounded final report. It appends exactly one user instruction and sets tool_choice to the
// protocol's "no tools" value; everything else is carried over untouched: the caller's history,
// opaque reasoning blocks/IDs, previous_response_id, system/instructions, tool definitions, model
// and other metadata stay byte-equivalent. It never forges an assistant or tool message and never
// claims completed success. This answer reaches the lead BECAUSE the status reader prefers it over
// an older report file once the generation finalized
// (the reader serves
// runtime_json.finalText / the Codex last-message as report_source 'final_result'/'last_message'
// with report_superseded 'finalization'), so finalization deliberately does NOT require a report
// WRITE (a denied or read-only worker still produces a report as its last message).
//
// minimumOutputForRequest(body, face, upstreamApi) is the protocol's own safe-contract minimum
// output allowance for a request that configures MANUAL extended thinking. The Anthropic manual
// contract is `budget_tokens >= 1024` together with `budget_tokens < max_tokens`
// (https://platform.claude.com/docs/en/build-with-claude/extended-thinking), so `budget_tokens + 1`
// is the smallest output allowance under which the caller's own configuration stays valid. Every
// other wire (a chat-translated route, the Responses face, adaptive/absent thinking) is 1. It is
// deliberately conservative and model-independent: some models additionally support interleaved
// thinking and accept a smaller max_tokens, and a beta header alone cannot prove that for a given
// model, so this never claims such a configuration is invalid -- the caller refuses its own cap
// (worker_output_allowance_incompatible) rather than silently disabling or lowering the caller's
// thinking, or raising the output ceiling to make the request fit.

// The one policy cap on a finalizing request: bound a handoff, not a measured optimum. The
// same constant is the generation-scoped output reserve normal admissions must leave alone, so the
// two can never disagree.
const FINALIZATION_MAX_OUTPUT_TOKENS = 8192;

const MINIMUM_MANUAL_THINKING_BUDGET = 1024;

// The final instruction. It asks for evidence and says plainly that a partial report is acceptable,
// so a worker that ran out of room mid-task reports what it actually did instead of inventing a
// completed summary. It also states outright that this request is the final response and that no
// tools remain: a nearly-spent allowance on its own read as "be efficient, keep working" and a model
// answered with tool-call markup as text instead of a report. Nothing about that is model-specific
// and nothing here names a model or parses a markup -- the instruction just says what the request is.
const FINALIZATION_INSTRUCTION = [
  'This request is the final response for this session: no further tools are available.',
  'Do not call or propose a tool call, read a brief or file, edit, run checks, or start new work of any kind.',
  'Answer now using only the evidence already present in this conversation.',
  'If the work never started, or the brief was not read, say so explicitly rather than describing work you did not do.',
  'Report the files you changed, the exact checks/evidence you ran and what they printed, the failures, and what is still unfinished.',
  'A partial report is acceptable -- report exactly what you know and what you did not get to.',
  'Any report file you wrote earlier is not updated after this point and your lead receives this answer in its place: restate everything the lead needs and correct anything in that file that is no longer true.',
  'Do not claim completion without evidence.',
].join(' ');

function _isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** The face's own name. A caller names the face directly ('anthropic' | 'responses'), which is what
 *  every production caller already does (oauth-proxy.js passes the name for the face it dispatched):
 *  this leaf therefore never loads a face module, by identity or otherwise. */
function _faceName(face) {
  if (face === 'anthropic' || face === 'responses') return face;
  throw new TypeError('worker finalization face must be the anthropic or responses face');
}

/**
 * Append one final-summary user instruction to a generation request and turn tools off.
 *
 * @param {object} body the ALREADY PARSED client request for this face
 * @param {'anthropic'|'responses'} face the face's own name
 * @returns {object} a new request object; the input is never mutated
 */
function applyWorkerFinalization(body, face) {
  if (!_isPlainObject(body)) throw new TypeError('worker finalization body must be a parsed request object');
  const name = _faceName(face);
  if (name === 'responses') {
    // The Responses API takes `input` as a string or an array of items; both shapes are preserved
    // exactly (a string becomes the same single user turn the codec itself normalizes to), and the
    // instruction is one appended user item carrying an `input_text` part.
    const instruction = { type: 'message', role: 'user', content: [{ type: 'input_text', text: FINALIZATION_INSTRUCTION }] };
    const input = Array.isArray(body.input)
      ? [...body.input, instruction]
      : typeof body.input === 'string' && body.input.length > 0
        ? [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: body.input }] }, instruction]
        : body.input === undefined || body.input === null || body.input === ''
          ? [instruction]
          : body.input; // an unexpected shape is carried verbatim rather than rewritten
    return { ...body, input, tool_choice: 'none' };
  }
  // Anthropic Messages: the instruction is one appended user text block; `tool_choice.type:'none'`
  // is the face's own "call no tools" value (chat-upstream's translator now maps it to 'none').
  const messages = Array.isArray(body.messages) ? [...body.messages, { role: 'user', content: [{ type: 'text', text: FINALIZATION_INSTRUCTION }] }] : body.messages;
  return { ...body, messages, tool_choice: { type: 'none' } };
}

/**
 * The smallest output allowance that keeps THIS request's own configuration valid, on the wire it
 * is actually sent to. 1 means "no protocol minimum" (the caller's configured cap is the only
 * bound). No model-name branch: an interleaved-thinking beta header is never read as proof.
 *
 * @param {object} body the parsed client request
 * @param {'anthropic'|'responses'} face the face that will send it
 * @param {string} upstreamApi the selected upstream API (routes.selectUpstream(...).api)
 * @returns {number} a positive safe integer
 */
function minimumOutputForRequest(body, face, upstreamApi) {
  if (_faceName(face) !== 'anthropic') return 1;
  // Only the native Anthropic Messages wire enforces the manual-thinking relationship: a
  // chat-translated route re-serializes into a completely different protocol (its translator sends
  // neither `thinking` nor `max_tokens` from this body verbatim), and the Responses face has its own
  // schema. A malformed or unsupported manual budget stays owned by existing provider validation.
  if (upstreamApi !== 'anthropic-messages') return 1;
  const thinking = _isPlainObject(body) ? body.thinking : null;
  if (!thinking || thinking.type !== 'enabled') return 1; // adaptive, disabled, absent or malformed
  const budget = thinking.budget_tokens;
  if (!Number.isSafeInteger(budget) || budget < MINIMUM_MANUAL_THINKING_BUDGET) return 1;
  // budget_tokens + 1 saturates instead of losing precision on an absurd (but still safe-integer) budget.
  return budget >= Number.MAX_SAFE_INTEGER ? Number.MAX_SAFE_INTEGER : budget + 1;
}

module.exports = {
  FINALIZATION_MAX_OUTPUT_TOKENS,
  FINALIZATION_INSTRUCTION,
  MINIMUM_MANUAL_THINKING_BUDGET,
  applyWorkerFinalization,
  minimumOutputForRequest,
};

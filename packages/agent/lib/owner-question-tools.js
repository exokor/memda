'use strict';

// The read-only owner-ask STATUS tool rides the SAME family tables this module already declares, so the
// frozen contract entry (packages/agent/mcp-contract/init/01.js + init/02.js) spreads it with no edit — the
// tool def/handler live in the sibling leaf lib/owner-ask-status-tool.js (which requires nothing, so
// this module stays a pure-data leaf on mcp-tool-annotations.js's load path).
const OWNER_ASK_STATUS_TOOL = require('./owner-ask-status-tool');

// The three owner-question MCP tool handlers — open, close, list.
//
// WHY THEY LIVE HERE. mcp-server.js is a frozen file (packages/agent/lint/file-size-freeze.json), so its
// dispatch keeps ONE thin row for the whole family and every line of behaviour lives in this module —
// the same seam lib/program-grant-tools.js gives the owner-grant tools.
//
// WHAT CTM OWNS. Nothing here decides anything: an owner question is a server-side row
// (owner_questions), the "answered" close is CTM's owner-evidence check against the caller's own
// transcript, and the dedupe is CTM's. These handlers only shape arguments and carry the caller
// identity; every CTM answer — and every typed refusal body, e.g. 422 `owner_words_unverified` — is
// raised by memory/ctm-context-client.js's shared `_wrapCtmDelegateError` as `<code>: <detail>`.
//
// THE CALLER IDENTITY IS THE PROXY'S, NEVER AN ARGUMENT. The stdio proxy injects the caller's CTM
// session id as `parent_agent_session_id` for tools in llm/worker-mcp-routing.js#CALLER_IDENTITY_TOOLS
// (the same field the program and grant tools send to CTM); the transport context is consulted as a
// fallback for transports that carry it there. An explicit `session` argument is deliberately NOT
// honoured: "only the asking session can open one" and "the asking session withdraws it",
// so a caller-supplied value would be a way to close someone else's question. The three names below ARE
// in CALLER_IDENTITY_TOOLS (llm/worker-mcp-routing.js), so the proxy injects that identity.

// THE TOOL CATALOG LIVES HERE TOO. mcp-contract.js is at its ratchet ceiling
// (lint/file-size-baseline.json), so it carries only thin rows that spread these tables — the
// declarations themselves (names, the shared rule sentence, the input schemas) live beside the handlers that
// implement them. mcp-contract.js still owns the surface: it spreads TOOLS into BASE_MCP_TOOLS,
// ANNOTATIONS into TOOL_ANNOTATIONS and OUTPUT_SCHEMAS into TOOL_OUTPUT_SCHEMAS, so
// applyMcpToolMetadata's gate 7.5 (an unannotated tool is a module-load error) still applies.

// The one sentence every one of the three descriptions must carry verbatim.
const OWNER_QUESTION_RULE = 'Use this for every question you ask your owner, then keep working; CTM keeps it in front of the owner and in your next deliveries until you close it. Close \'answered\' only by quoting the owner\'s own words.';

// An ADVISORY the open carries back when the question reads as a request for
// PERMISSION to start, staff or resume a lane. Per a product decision, starting, resuming, ending and
// sequencing lanes inside the charter is the EM's own call rather than an owner-tier question; the sa
// skill (both harness templates) lists the same rule, and this names it on the tool path.
// ADVISORY ONLY — the question is still opened and CTM still
// answers 201; nothing here refuses, blocks or rewrites it. The predicate is deliberately conservative:
// it fires only when the text carries a lane noun AND a lane-start verb AND a permission signal, so an
// owner-tier ask about a lane ("should I push the lane branch?") never trips it.
const LANE_START_ADVISORY_NOTE = 'Starting, staffing, resuming and sequencing lanes inside your charter '
  + 'is your decision, not the owner\'s — the charter scope plus the owner\'s request is your authority; '
  + 'open a question only for an owner-tier item (push, publish, primary restart) or a trade-off whose '
  + 'outcome the owner would care about.';
const LANE_NOUN_RE = /\blanes?\b/i;
const LANE_START_VERB_RE = /\b(?:start(?:s|ed|ing)?|create(?:s|d|ing)?|open(?:s|ed|ing)?|staff(?:s|ed|ing)?|launch(?:es|ed|ing)?|resume(?:s|d|ing)?|spins? up|spinning up|kicks? off|kicking off|begins?|began|beginning)\b/i;
const PERMISSION_SIGNAL_RE = /\b(?:should i|shall i|may i|can i|do you want me to|is it ok(?:ay)?|ok(?:ay)? for me to|permission|approve|your call|go ahead|not yet)\b/i;
const ASKS_OWNER_RE = /\?\s*$/;

/**
 * The lane-start permission advisory for an owner question, or `null` when it is not one. Pure.
 * @param {unknown} question the owner question text under consideration
 * @returns {{code: string, note: string}|null}
 */
function laneStartPermissionAdvisory(question) {
  const text = typeof question === 'string' ? question : '';
  if (!text) return null;
  if (!LANE_NOUN_RE.test(text) || !LANE_START_VERB_RE.test(text)) return null;
  if (!PERMISSION_SIGNAL_RE.test(text) && !ASKS_OWNER_RE.test(text)) return null;
  return { code: 'em_decides_lane_start', note: LANE_START_ADVISORY_NOTE };
}

const TOOLS = Object.freeze([
  {
    name: 'memda_owner_question_open',
    description: `${OWNER_QUESTION_RULE} Ask ONE question: put the ask itself in \`ask\` (a single line ending in "?", 12-200 characters) — it is the card headline and is never cut — and put the situation and trade-offs in \`question\` (20-1000 characters), which is shown behind "Details". \`how_to_answer\` (1-300 characters) is required and is shown to the owner beside the question. Pass \`options\` (up to 4 short labels) when the answer is a choice, so the owner gets one button per option. A pending grant already shows to the owner as its own card; do not open a question to point at it. CTM keeps the row open, re-surfaces it in your deliveries and reminds the owner on a fixed cadence (30 min, 2 h, 6 h, 24 h, then daily) until you close it. Opening the same question twice (same words, ignoring case and whitespace) returns the existing row with reused:true instead of filing a second one. If the owner dismissed this question's exact evidence, CTM answers reused:true with suppressed:'owner_dismissed' and files nothing — pass new \\\`facts\\\` or a \\\`deadline_ms\\\` to re-surface it rather than re-sending the same text. Nothing is blocked while you wait: keep supervising, and check memda_owner_questions for the answer.`,
    inputSchema: {
      type: 'object',
      properties: {
        ask: { type: 'string', minLength: 12, maxLength: 200, description: 'The ONE question the owner answers, as a single line ending in "?". Shown as the card headline, never cut.' },
        question: { type: 'string', minLength: 20, maxLength: 1000, description: 'Context: the situation and trade-offs behind the ask. Shown behind "Details".' },
        how_to_answer: { type: 'string', minLength: 1, maxLength: 300, description: 'How the owner answers, e.g. "say \\"go\\" to run the read-only check" (1-300 characters); shown to the owner beside the question' },
        options: { type: 'array', maxItems: 4, items: { type: 'string', minLength: 1, maxLength: 80 }, description: 'Answer labels shown as buttons, e.g. ["A: dev instance","B: skip"]' },
        facts: { type: 'string', maxLength: 2000, description: 'Optional new facts about this question. The owner dismisses a card until its evidence changes, so attach facts here to re-surface a card the owner already dismissed — a re-send with the same facts stays suppressed.' },
        deadline_ms: { type: 'number', description: 'Optional epoch-ms deadline. If the owner dismisses the card before this time, the reminder tick re-raises it once as a new card once the deadline passes.' },
        timeout_ms: { type: 'number', description: 'CTM call timeout (default 30000)' },
      },
      required: ['ask', 'question', 'how_to_answer'],
    },
  },
  {
    name: 'memda_owner_question_close',
    description: `${OWNER_QUESTION_RULE} Close ONE open question as \'answered\' (only with owner_words quoted verbatim from the owner\'s own message — CTM refuses 422 owner_words_unverified when its own transcript holds no such owner-typed row since the question was asked), as \'withdrawn\' (with a reason of 10-300 characters; refused 409 followup_open while the linked follow-up is still open — unless you pass no_owner_action true, which is the right call when nobody needs to act), or as \'dismissed\' (the owner asked to stop — the owner\'s own words are checked exactly as for \'answered\', and CTM records it as withdrawn with close_kind owner_dismissed and dismisses the linked follow-up). Machine updates, another session\'s asks and the passage of time never close a question.`,
    inputSchema: {
      type: 'object',
      properties: {
        question_id: { type: 'string', description: 'The oq_ id of the question to close, as memda_owner_questions returned it' },
        state: { type: 'string', enum: ['answered', 'withdrawn', 'dismissed'], description: '\'answered\' when the owner answered it; \'withdrawn\' when you are taking it back; \'dismissed\' when the owner asked to stop (owner_words required, verified like \'answered\')' },
        owner_words: { type: 'string', description: 'The owner\'s OWN words, verbatim, that answer the question — required for state \'answered\' and for state \'dismissed\', and checked against the owner-typed rows of your session' },
        reason: { type: 'string', description: 'Why you are withdrawing the question (10-300 characters, shown on the owner\'s board) — required for state \'withdrawn\'' },
        no_owner_action: { type: 'boolean', description: 'true = nobody needs to act: an existing grant or ruling already covers it, or the work is done. Only with state \'withdrawn\'; closes the question even while its follow-up is open (the follow-up stays open as your own item) — do not mention it to the owner.' },
        timeout_ms: { type: 'number', description: 'CTM call timeout (default 30000)' },
      },
      required: ['question_id', 'state'],
    },
  },
  {
    name: 'memda_owner_questions',
    description: `${OWNER_QUESTION_RULE} List the calling session's own open questions (oldest first, with the age CTM computed) plus the owner grants it is still waiting on. Read-only.`,
    inputSchema: {
      type: 'object',
      properties: {
        timeout_ms: { type: 'number', description: 'CTM call timeout (default 30000)' },
      },
      required: [],
    },
  },
  // The ask-status read. A COPY (never the frozen source object) — buildMcpToolRegistry
  // deep-freezes the array it is given.
  ...OWNER_ASK_STATUS_TOOL.TOOLS.map((tool) => ({ ...tool })),
]);

// The same four hints every other core tool carries, declared here so the frozen
// contract file only spreads them. open/close each write one state change (CTM answers 409 not_open to
// a second close of the same row); the list is a read of CTM's own store. The ask-status read is
// a closed-world, idempotent read of this pool's own ask ledger.
const ANNOTATIONS = Object.freeze({
  memda_owner_question_open: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  memda_owner_question_close: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  memda_owner_questions: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  ...OWNER_ASK_STATUS_TOOL.ANNOTATIONS,
});

// CTM owns every answer body (the question row plus `reused`, the closed row, and the
// questions+pending_grants read model), so these stay open objects rather than a second, drifting copy
// of that shape — the landing tools' rule. The ask-status read declares its own shape.
const OUTPUT_SCHEMAS = Object.freeze({
  memda_owner_question_open: { type: 'object', additionalProperties: true },
  memda_owner_question_close: { type: 'object', additionalProperties: true },
  memda_owner_questions: { type: 'object', additionalProperties: true },
  ...OWNER_ASK_STATUS_TOOL.OUTPUT_SCHEMAS,
});

const TOOL_NAMES = Object.freeze([
  'memda_owner_question_open',
  'memda_owner_question_close',
  'memda_owner_questions',
  // The ask-status read rode in on this family's tables (see the require above).
  ...OWNER_ASK_STATUS_TOOL.TOOL_NAMES,
]);

// The caller's CTM session id: the proxy-injected `parent_agent_session_id`, then the transport
// context. Never `args.session` (see the header).
function ownerQuestionCallerSessionId(args = {}, context = {}) {
  for (const value of [args.parent_agent_session_id, context && context.parentAgentSessionId, context && context.ctmSessionId]) {
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return '';
}

/** A required string argument, trimmed; throws CTM's own `caller_unresolved`-class input error. */
function requiredString(args, key, hint) {
  const value = args && args[key];
  if (typeof value === 'string' && value.trim()) return value.trim();
  const err = new Error(hint ? `${key} is required: ${hint}` : `${key} is required`);
  err.code = `${key}_required`;
  throw err;
}

function callerSessionOrThrow(args, context) {
  const callerSessionId = ownerQuestionCallerSessionId(args, context);
  if (!callerSessionId) {
    // REPORT-worthy by construction: without an identity CTM cannot tell whose question this is, so the
    // tool says why instead of sending a blank header the route would read as an answer about someone
    // else's row.
    const err = new Error('caller_unresolved: no CTM session identity for this caller; the owner-question tools need the proxy-injected caller session id');
    err.code = 'caller_unresolved';
    throw err;
  }
  return callerSessionId;
}

/** POST /api/owner-questions — the caller records one question. */
async function executeOwnerQuestionOpen(ctmContextClient, args = {}, context = {}) {
  const callerSessionId = callerSessionOrThrow(args, context);
  // A refused open TELLS the asker the rule — a status
  // report or FYI belongs in its own transcript, not on the owner's card.
  const ask = requiredString(args, 'ask',
    'the ONE question the owner answers, as a single line ending in "?". A status report or FYI is not a question — report it in your own transcript instead.');
  const question = requiredString(args, 'question');
  const opened = await ctmContextClient.ownerQuestionOpen({
    callerSessionId,
    ask,
    question,
    // Absent stays absent, so a call that never mentioned the answer form posts exactly `{ ask, question }`.
    howToAnswer: typeof args.how_to_answer === 'string' ? args.how_to_answer : undefined,
    // The option labels ride the same open; a caller that never named them posts none.
    options: Array.isArray(args.options) ? args.options : undefined,
    // The optional facts and deadline. ABSENT STAYS ABSENT — the
    // key is not posted at all, so a call that named neither posts exactly the previous body (the MCP
    // contract test asserts that body key-for-key). CTM echoes `suppressed:'owner_dismissed'` when the
    // owner already dismissed this evidence — the caller sees it in `opened.suppressed`.
    ...(typeof args.facts === 'string' && args.facts ? { facts: args.facts } : {}),
    ...(Number.isFinite(Number(args.deadline_ms)) ? { deadlineMs: Number(args.deadline_ms) } : {}),
    timeoutMs: Number(args.timeout_ms) || 30000,
  });
  // ADVISORY only. A question that reads as a request for permission to start, staff
  // or resume a lane is still opened (CTM files it, 201) — the caller just gets the rule back so an EM
  // can withdraw it and keep working. Nothing is refused, blocked or rewritten; a non-object CTM body
  // (an unexpected shape) is returned untouched.
  const advisory = laneStartPermissionAdvisory(question);
  return advisory && opened && typeof opened === 'object' ? { ...opened, advisory } : opened;
}

// CTM answers a refused `answered` close with 422 `owner_words_unverified`
// PLUS the `reason` naming WHY (`quote_not_found | not_human | programmatic_match |
// evidence_unavailable | reader_missing`). `_wrapCtmDelegateError` derives the error code from
// `body.error || body.reason || body.code`, so the bare reason would become the code and the
// refusal would read `programmatic_match: …`. Re-shape it to `<code> (<reason>)` — e.g.
// `owner_words_unverified (programmatic_match)` — so the EM sees the one code it can act on
// (retry with the owner's own words) alongside why its words were not accepted. Every other CTM
// throw is returned untouched.
//
// CTM's `close()` refusals now carry `field` (which argument to fix) and
// `rule` (one sentence why). `_wrapCtmDelegateError` drops both, leaving a bare `invalid_request` the
// EM cannot act on, so name them in the message — `invalid_request (field owner_words: <rule>)` —
// keeping `err.code`/`err.status`/`err.body` (and adding `err.field`/`err.rule`). The 422
// `owner_words_unverified` shape above is handled first and is unchanged.
function ownerWordsRefusal(err) {
  const body = err && err.body;
  if (!body || typeof body !== 'object') return err;
  if (body.code === 'owner_words_unverified' && body.reason) {
    const reason = String(body.reason);
    const reshaped = new Error(`owner_words_unverified (${reason})`);
    reshaped.code = 'owner_words_unverified';
    reshaped.reason = reason;
    reshaped.field = body.field;
    reshaped.rule = body.rule;
    reshaped.detail = String(err.detail || body.detail || body.message || '').trim();
    reshaped.status = err.status;
    reshaped.body = body;
    return reshaped;
  }
  if (body.field || body.rule) {
    const code = String(body.code || body.error || 'invalid_request');
    const parts = [];
    if (body.field) parts.push(`field ${body.field}`);
    if (body.rule) parts.push(String(body.rule));
    const reshaped = new Error(parts.length ? `${code} (${parts.join(': ')})` : code);
    reshaped.code = code;
    reshaped.detail = String(err.detail || body.detail || body.message || '').trim();
    reshaped.field = body.field;
    reshaped.rule = body.rule;
    reshaped.status = err.status;
    reshaped.body = body;
    return reshaped;
  }
  return err;
}

/** POST /api/owner-questions/:id/close — CTM verifies the owner's words. */
async function executeOwnerQuestionClose(ctmContextClient, args = {}, context = {}) {
  try {
    const payload = {
      callerSessionId: callerSessionOrThrow(args, context),
      questionId: requiredString(args, 'question_id'),
      state: requiredString(args, 'state'),
      ownerWords: typeof args.owner_words === 'string' ? args.owner_words : undefined,
      reason: typeof args.reason === 'string' ? args.reason : undefined,
      timeoutMs: Number(args.timeout_ms) || 30000,
    };
    // "Nobody needs to act". The flag is ON THE WIRE only when it is TRUE — a call
    // that never mentioned it sends the object it always did (the module's off-the-wire-when-absent
    // rule, and what tests-integration/mcp-contract.test pins). CTM owns the rule (withdrawn only).
    if (args.no_owner_action === true) payload.noOwnerAction = true;
    return await ctmContextClient.ownerQuestionClose(payload);
  } catch (err) {
    throw ownerWordsRefusal(err);
  }
}

/** GET /api/owner-questions/mine — the caller's own open questions + pending grants. */
async function executeOwnerQuestions(ctmContextClient, args = {}, context = {}) {
  return ctmContextClient.ownerQuestionsMine({
    callerSessionId: callerSessionOrThrow(args, context),
    timeoutMs: Number(args.timeout_ms) || 30000,
  });
}

// mcp-server.js's ONE dispatch row: the three names share this table rather than three case labels,
// which keeps the frozen file's growth to a single line.
const OWNER_QUESTION_TOOL_EXECUTORS = Object.freeze({
  memda_owner_question_open: executeOwnerQuestionOpen,
  memda_owner_question_close: executeOwnerQuestionClose,
  memda_owner_questions: executeOwnerQuestions,
  // The ask-status read delegates to its own leaf module (which owns the shaping and
  // `next` sentence); the injected CTM client is threaded through unchanged.
  memda_owner_ask_status: (ctmContextClient, args, context) => OWNER_ASK_STATUS_TOOL.runOwnerAskStatusTool('memda_owner_ask_status', args, context, ctmContextClient),
});

// The CTM client is REQUIRED, never required() here: this module stays a leaf of the mcp-server
// dispatch (mcp-server.js passes its own ctmContextClient), so the loader/import contract sees no
// module-graph edge to memory/ctm-context-client.js and the dependency ceiling stays put. (That is
// the rule lib/session-ask-tools.js states for the identical seam; lib/program-grant-tools.js's lazy
// `|| require(...)` is the older spelling of it, and dependency-lint's count is already at its
// ceiling.) mcp-tool-annotations.js requires this module on its pure-data path, so the leaf property
// is load-bearing, not cosmetic.
function runOwnerQuestionTool(name, args = {}, context = {}, ctmContextClient = null) {
  const executor = OWNER_QUESTION_TOOL_EXECUTORS[name];
  if (!executor) throw new Error(`unknown owner-question tool: ${name}`);
  if (!ctmContextClient) {
    const err = new Error('ctm_client_unavailable: the owner-question tools need the injected CTM context client (mcp-server.js passes ctmContextClient)');
    err.code = 'ctm_client_unavailable';
    throw err;
  }
  return executor(ctmContextClient, args, context);
}

module.exports = {
  TOOL_NAMES,
  TOOLS,
  ANNOTATIONS,
  OUTPUT_SCHEMAS,
  OWNER_QUESTION_TOOL_EXECUTORS,
  OWNER_QUESTION_RULE,
  LANE_START_ADVISORY_NOTE,
  laneStartPermissionAdvisory,
  ownerQuestionCallerSessionId,
  runOwnerQuestionTool,
  executeOwnerQuestionOpen,
  executeOwnerQuestionClose,
  executeOwnerQuestions,
};

'use strict';

// EVERY AUTO-MODE DENIAL IN A PROGRAM LANE REACHES THE LANE'S EM. A refusal in auto mode draws no
// dialog, so before this module the shadow approver never saw it and the lane simply could not run the
// call: the EM — the one party who can answer — was never told. Claude Code 2.1.337's `PermissionDenied`
// event carries the exact `tool_name` / `tool_input` / `tool_use_id` / `reason`, so this module is the
// one place that turns such a denial (and CTM's OWN PreToolUse deny for a program lane, 's
// `ctm_hook` kind) into ONE `lane.denial` program event addressed to the lane's EM.
//
// WHY A PROGRAM EVENT AND NOT ONLY A MEMORY INDEX. The event is the DURABLE record — it survives a
// restart, and the EM's answer reads it back. The in-memory index below is a CACHE whose
// only jobs are the board chip and the ledger fact
// (lib/program/progress-ledger.js#lane_denied), exactly as lib/program/lane-approvals.js keeps a pending
// map beside its own event. closes an entry; this module never does.
//
// KINDS ARE DERIVED, NEVER GUESSED. `classifyReason` reads ONLY the documented reason forms: a
// reason starting with `Auto mode could not evaluate` and the literal `Classifier unavailable` are
// `no_verdict` — Claude could not decide, so the session's auto-mode check is LOST for the rest of the
// session and the only fix is a relaunch. Every other form
// INCLUDING an empty or unrecognised one, is `classifier`: the EM must still see it, so an unknown form
// can never silently drop a denial. `ctm_hook` is CTM's own PreToolUse deny, minted by the route rather
// than by the PermissionDenied hook.
//
// NO SILENT WAITS, NO STORM. The same (`session`, `input_hash`) while one denial is open does NOT
// mint a second event — the same rule lib/program/lane-approvals.js:257-261 keeps for a re-parked
// approval id, and the rule that ends an approval storm. `input_hash` is
// sha256(tool_name + '\n' + canonical JSON of tool_input) over recursively key-sorted objects, so two
// spellings of the same call hash alike and an argument ORDER change is not a new denial.
//
// ADDS, BESIDE THIS MODULE'S OWN `openById`: `consumeAllowance({sessionId, toolName, toolInput})`
// (the PreToolUse first check, TTL `LANE_DENIAL_ALLOWANCE_TTL_MS`) and the EM's answer (`answerDenial`
// called by lib/program/lane-denial-door.js) that closes an entry here. mints and reads
// answers. The owner-ask linkage (`markOwnerAsked`/`readOwnerAsk`/`clearOwnerAsk`) is the tuple the
// owner-question close-back needs to route a verified owner "allow" back to the denial it settles.

const crypto = require('node:crypto');
const { laneOfSession, approvalTier } = require('./lane-approvals');
const { tlDecisionsEnabled } = require('./tl-decisions-flag');
// The command text is redacted by the SAME reader the approval pipeline already uses — the one
// lib/blocking-dialog.js masks dialog excerpts with. `approval-ai-refinement` is loaded at boot by every
// CTM process (server/init/02.js), so this edge costs nothing at runtime.
const { redactApprovalText } = require('../approval-ai-refinement');

/** Claude could not decide — no classifier verdict for this call. */
const KIND_CLASSIFIER = 'classifier';
/** No verdict, so the session's auto-mode review is lost. */
const KIND_NO_VERDICT = 'no_verdict';
/** CTM's own PreToolUse deny in a program lane (minted by the route, never by the hook). */
const KIND_CTM_HOOK = 'ctm_hook';

/** The documented prefix of a no-verdict reason (the vendor's own wording). */
const NO_VERDICT_PREFIX = 'Auto mode could not evaluate';
/** The classifier/server-failure reason, verbatim. */
const CLASSIFIER_UNAVAILABLE = 'Classifier unavailable';

/** The address of one denial. */
const DENIAL_ID_PREFIX = 'den:';
/** The summary's ceiling — a line a prompt can carry, never the whole tool input. */
const COMMAND_MAX = 200;

/**
 * How long an EM's allowance is good for. Long enough that a lane which was mid-turn when
 * the EM answered can still run the call on its next step; short enough that a forgotten allowance cannot
 * authorise the same input tomorrow. The lane is TOLD to re-run the call immediately ("Run exactly the
 * same call again"), so 30 minutes is a generous ceiling rather than the expected latency.
 */
const LANE_DENIAL_ALLOWANCE_TTL_MS = 30 * 60e3;

// the cache: one open denial per lane ticket (the board/ledger read it by ticket) AND by id (the
// EM's tool names the id). Both hold the SAME entry object, so closing one is closing the other.
const openByTicket = new Map();
const openById = new Map();

// The one-shot allowances the EM has granted, keyed by the EXACT call they authorise
// `sessionId \n toolName \n inputHash`. A key that is not the exact triple is not honoured
// and `consumeAllowance` deletes the row on the first match, so a second identical call is not
// auto-allowed. Expiry is checked at consume time (not by a timer): a stale row is simply dead.
const allowances = new Map();

// The owner question a denial opened, keyed by the question id. The close-back hook
// (owner-questions.js) reads the row back by id, so the linkage survives the request that opened it.
const ownerAsks = new Map();

// The ONE program-event router, installed at boot by the owned, boot-reachable caller that already
// receives it (lib/program/watchdog-wiring.js#startProgramWatchdog ← lib/program/events-wiring.js
// #startProgramEvents). A THUNK, read late, so boot order is never a hazard — the same discipline
// lib/program/lane-approvals.js#installLaneEventRouter keeps for the db module. `deps.router` always
// wins, so a test (and a future caller) can drive the module without booting a server.
let _router = null;

/**
 * Bind the ONE program-event router `recordDenial` enqueues through. Idempotent; a falsy router clears
 * it. An unbound module still records in memory and logs the failure — a missing router is a wiring
 * gap, never a silent drop.
 * @param {{enqueue:Function}|null} router
 * @returns {{enqueue:Function}|null}
 */
function installDenialRouter(router) {
  _router = router && typeof router.enqueue === 'function' ? router : null;
  return _router;
}

/** Test-only: forget every open denial, every allowance, every owner linkage and the installed router. */
function _resetForTests() {
  openByTicket.clear();
  openById.clear();
  allowances.clear();
  ownerAsks.clear();
  _router = null;
}

/**
 * The kind of one denial, from the documented reason forms ONLY. Trimmed first, so trailing
 * whitespace in the vendor's sentence is not a different kind. Unknown, empty and non-string reasons
 * are `classifier` — the EM sees them, and nothing is ever dropped for being unrecognised.
 * @param {*} reason the hook payload's `reason`
 * @returns {'classifier'|'no_verdict'}
 */
function classifyReason(reason) {
  const text = String(reason === undefined || reason === null ? '' : reason).trim();
  if (text.startsWith(NO_VERDICT_PREFIX)) return KIND_NO_VERDICT;
  if (text === CLASSIFIER_UNAVAILABLE) return KIND_NO_VERDICT;
  return KIND_CLASSIFIER;
}

/**
 * Canonical form of a JSON value — objects rebuilt with their keys SORTED, recursively; arrays keep
 * their order (an argument list's order is meaningful). `undefined` becomes `null` so the canonical text
 * of `{a:undefined}` and `{a:null}` is one string rather than two.
 * @param {*} value
 * @returns {*}
 */
function canonicalize(value) {
  if (Array.isArray(value)) return value.map((item) => canonicalize(item));
  if (value && typeof value === 'object') {
    const out = {};
    for (const key of Object.keys(value).sort()) out[key] = canonicalize(value[key]);
    return out;
  }
  return value === undefined ? null : value;
}

/**
 * `sha256(tool_name + '\n' + canonical JSON of tool_input)`. NEVER THROWS — a circular or hostile
 * tool_input falls back to its own `String` form, so a denial is never lost to a hash failure.
 * @param {*} toolName
 * @param {*} toolInput
 * @returns {string} lowercase hex
 */
function inputHashOf(toolName, toolInput) {
  const input = toolInput === undefined || toolInput === null ? {} : toolInput;
  let canonicalText;
  try {
    canonicalText = JSON.stringify(canonicalize(input));
  } catch {
    // expected: a circular/hostile tool_input has no canonical JSON — its own string form still hashes
    canonicalText = String(input);
  }
  return crypto.createHash('sha256').update(`${String(toolName === undefined || toolName === null ? '' : toolName)}\n${canonicalText}`).digest('hex');
}

/**
 * The command summary the event carries — the tool's own primary argument (the same fields
 * lib/approval-hook.js#CLAUDE_TOOL_TO_CONTEXT maps), else a compact rendering of the whole tool input
 * else the tool name alone. Whitespace-collapsed, masked by the SAME `redactApprovalText` the approval
 * pipeline uses, then clipped. Always a string; never throws.
 * @param {*} toolName
 * @param {*} toolInput
 * @returns {string}
 */
function summarizeCommand(toolName, toolInput) {
  const ti = toolInput && typeof toolInput === 'object' ? toolInput : {};
  const primary = ti.command || ti.file_path || ti.notebook_path || ti.pattern || ti.url || '';
  let raw = String(primary === undefined || primary === null ? '' : primary);
  if (!raw.trim()) {
    try {
      const json = JSON.stringify(ti);
      raw = json && json !== '{}' ? `${String(toolName || '')} ${json}` : String(toolName || '');
    } catch {
      // expected: a circular tool_input has no JSON rendering — the tool name alone names the call
      raw = String(toolName || '');
    }
  }
  return redactApprovalText(raw.replace(/\s+/g, ' ').trim()).slice(0, COMMAND_MAX);
}

/** The event payload for ONE open denial — every field the EM's line and answer tool need. */
function payloadFor(entry) {
  return {
    denial_id: entry.denialId,
    ticket_id: entry.ticketId,
    slug: entry.slug,
    tool_name: entry.toolName,
    command: entry.command,
    reason: entry.reason,
    kind: entry.kind,
    tier: entry.tier,
    input_hash: entry.inputHash,
    at: entry.at,
  };
}

/** Enqueue the ONE `lane.denial` event. REPORTED on failure (never a silent wait): the entry stays open
 *  in the cache, so the board and the ledger still name it. */
async function enqueueDenial(lane, entry, deps) {
  const router = deps.router && typeof deps.router.enqueue === 'function' ? deps.router : _router;
  if (!router) {
    console.error(`[lane-denial] no EM event router installed; ${entry.denialId} recorded in memory only`);
    return null;
  }
  try {
    return await router.enqueue({ programId: lane.programId, target: lane.emSessionId, kind: 'lane.denial', payload: payloadFor(entry) });
  } catch (error) {
    // REPORT: a failed enqueue is not a silent wait — the denial is still open in the cache and on the board
    console.error('[lane-denial] EM event enqueue failed:', (error && error.message) || error);
    return null;
  }
}

/** Is a denial with this exact `(sessionId, inputHash)` already open? (the storm guard). */
function findOpen(sessionId, inputHash) {
  for (const entry of openById.values()) {
    if (entry.sessionId === sessionId && entry.inputHash === inputHash) return entry;
  }
  return null;
}

/**
 * Record ONE auto-mode denial (or CTM's own PreToolUse deny) for the session's lane.
 *
 * No-op (`{recorded:false}`) unless the session is a program LANE and `tlDecisionsEnabled` — with the
 * flag off there is no EM decider, so nothing changes for today's sessions.
 *
 * A repeat of the same (`session`, `input_hash`) while a denial is open returns
 * `{recorded:true, deduped:true}` and enqueues NOTHING.
 *
 * NEVER REJECTS: the caller's answer — a refusal that already happened — must never change
 * because a record failed. Any throw (store lookup, redaction, router) is reported ONCE to stderr as
 * `[lane-denials] record_failed session=<id8> reason=<message>` and turned into
 * `{recorded:false, error:'record_failed'}`; the hook answer is the caller's, never this module's.
 *
 * @param {{session?:object|null, toolName?:string, toolInput?:*, toolUseId?:string, reason?:string,
 *   source?:'auto_mode'|'ctm_hook', verdict?:object|null}} input
 * `verdict` is CTM's OWN decideApproval verdict for the denied input ('s one table is applied to
 * it). The auto-mode `PermissionDenied` path deliberately has NO verdict (it never runs decideApproval
 * fix 3), so a missing/empty `verdict` yields `tier: null` rather than a fabricated default
 * recomputes the tier from the full verdict when the EM answers. The `command` in the event is
 * ALWAYS derived here from `toolInput` — there is deliberately no caller override, so no path
 *   can put unredacted tool input on the event.
 * @param {{db?:object|Function, router?:object, lane?:object|null, now?:Function}} [deps]
 * @returns {Promise<{recorded:boolean, denialId?:string, kind?:string, tier?:string|null,
 *   deduped?:boolean, error?:string}>}
 */
async function recordDenial(input = {}, deps = {}) {
  try {
    return await recordDenialOnce(input, deps);
  } catch (error) {
    // expected: a store/router/redaction failure is REPORTED here and never reaches the hook answer
    const session = input && input.session;
    const id8 = session && session.id !== undefined && session.id !== null ? String(session.id).slice(0, 8) : '';
    console.error(`[lane-denials] record_failed session=${id8} reason=${(error && error.message) || error}`);
    return { recorded: false, error: 'record_failed' };
  }
}

/** The body of `recordDenial`; every throw is caught by the wrapper above. */
async function recordDenialOnce(input = {}, deps = {}) {
  const session = input.session || null;
  const sessionId = session && session.id !== undefined && session.id !== null ? String(session.id) : '';
  const lane = deps.lane || laneOfSession(sessionId, deps);
  if (!lane || !tlDecisionsEnabled()) return { recorded: false };

  const toolName = String(input.toolName === undefined || input.toolName === null ? '' : input.toolName);
  const inputHash = inputHashOf(toolName, input.toolInput);
  const kind = input.source === 'ctm_hook' ? KIND_CTM_HOOK : classifyReason(input.reason);

  // the dedup: the SAME call for the SAME session while a denial is open is not a second denial.
  const open = findOpen(sessionId, inputHash);
  if (open) {
    return { recorded: true, deduped: true, denialId: open.denialId, kind: open.kind, tier: open.tier };
  }

  const at = typeof deps.now === 'function' ? Number(deps.now()) : Date.now();
  const toolUseId = input.toolUseId === undefined || input.toolUseId === null ? '' : String(input.toolUseId);
  // fix 3: `approvalTier` is pure and cheap (no LLM), but it can only tier the CTM verdict it is
  // HANDED. The auto-mode `PermissionDenied` path never runs `decideApproval` (lib/api/permissions.js
  // answers the refusal before the cascade), so it has NO verdict: with an empty one `approvalTier`
  // would default to `'auto'` — a claim CTM never made. Record `tier: null` instead; recomputes the
  // real tier from the full verdict when the EM answers. A supplied verdict (CTM's own PreToolUse deny
  // kind `ctm_hook`, or a caller's) still tiers through the one table.
  const verdict = input.verdict;
  const hasVerdict = verdict !== null && typeof verdict === 'object' && Object.keys(verdict).length > 0;
  const entry = {
    // Addressed by the tool call, falling back to the input hash when the vendor sent no id.
    denialId: `${DENIAL_ID_PREFIX}${toolUseId || inputHash.slice(0, 16)}`,
    ticketId: lane.ticketId,
    programId: lane.programId,
    slug: lane.slug,
    sessionId,
    inputHash,
    kind,
    tier: hasVerdict ? approvalTier({ verdict, lane }) : null,
    // CTM's OWN verdict, kept so the EM's answer door can recompute a null tier through 's
    // one table without an LLM call. Bounded to the fields `approvalTier` reads — never the whole object
    // so nothing else on the verdict can leak into a denial.
    verdict: hasVerdict ? { decision: verdict.decision, reasonCode: verdict.reasonCode || verdict.reason_code, cls: verdict.cls !== undefined ? verdict.cls : verdict.classes } : null,
    toolName,
    reason: String(input.reason === undefined || input.reason === null ? '' : input.reason),
    // The ONE redaction path — the tool's own primary argument, masked by `redactApprovalText`.
    command: summarizeCommand(toolName, input.toolInput),
    at,
  };
  // The newest denial for a lane is the one the board and the ledger name; an older one stays in the
  // durable event log and is answered by its own id.
  openByTicket.set(lane.ticketId, entry);
  openById.set(entry.denialId, entry);

  // No verdict means Claude turned auto mode OFF for the rest of the session, so the lane's
  // liveness must say so — lib/program/lane-liveness.js#review_lost reads this stamp.
  if (kind === KIND_NO_VERDICT && session) session._laneReviewLost = { at, denial_id: entry.denialId };

  await enqueueDenial(lane, entry, deps);
  return { recorded: true, denialId: entry.denialId, kind: entry.kind, tier: entry.tier };
}

/**
 * The lane's open denial, as a read-only snapshot — or null. The ledger's own reader (it needs the
 * stable `at` stamp a fact key is built from) and the shape the door will close.
 * @param {string} ticketId
 * @returns {{denial_id:string, kind:string, tier:string|null, at:number, tool_name:string, command:string
 *   input_hash:string}|null}
 */
function openDenialFor(ticketId) {
  const entry = openByTicket.get(String(ticketId === undefined || ticketId === null ? '' : ticketId));
  if (!entry) return null;
  return {
    denial_id: entry.denialId,
    kind: entry.kind,
    tier: entry.tier,
    at: entry.at,
    tool_name: entry.toolName,
    command: entry.command,
    input_hash: entry.inputHash,
  };
}

/**
 * The board chip — `{denial_id, kind, tier, age_s}` — or null (the same shape and the same
 * injected clock as lib/program/lane-approvals.js#readLaneApproval).
 * @param {string} ticketId
 * @param {number} [now] epoch ms
 * @returns {{denial_id:string, kind:string, tier:string|null, age_s:number}|null}
 */
function readOpenDenial(ticketId, now = Date.now()) {
  const entry = openDenialFor(ticketId);
  if (!entry) return null;
  const ageMs = Math.max(0, Number(now) - Number(entry.at));
  return { denial_id: entry.denial_id, kind: entry.kind, tier: entry.tier, age_s: Math.round(ageMs / 1000) };
}

/** The open entry for a denial id, or null. */
function openDenialById(denialId) {
  return openById.get(String(denialId === undefined || denialId === null ? '' : denialId)) || null;
}

/** The ONE key of an allowance — the exact `(sessionId, toolName, inputHash)` triple. */
function allowanceKey(sessionId, toolName, inputHash) {
  return `${String(sessionId)}\n${String(toolName)}\n${String(inputHash)}`;
}

/** Drop every allowance older than the TTL. Called on grant so the map cannot grow without bound. */
function sweepAllowances(at) {
  for (const [key, entry] of allowances) {
    if (at - entry.at > LANE_DENIAL_ALLOWANCE_TTL_MS) allowances.delete(key);
  }
}

/**
 * The EM allowed ONE exact call. Store it under its exact `(sessionId, toolName, inputHash)`
 * triple; the next PreToolUse of THAT call consumes it (lib/claude-approval-hook-route.js). One-shot by
 * construction — nothing here is consulted twice.
 *
 * A call missing any of the three parts is NOT stored: an allowance keyed on a blank tool name would be
 * honoured for every tool, which is exactly the widening forbids.
 * @param {{sessionId:string, toolName:string, inputHash:string, denialId?:string, now?:number}} input
 * @returns {{sessionId:string, toolName:string, inputHash:string, denialId:string, at:number}|null}
 */
function grantAllowance(input = {}) {
  const sessionId = input.sessionId === undefined || input.sessionId === null ? '' : String(input.sessionId);
  const toolName = input.toolName === undefined || input.toolName === null ? '' : String(input.toolName);
  const inputHash = input.inputHash === undefined || input.inputHash === null ? '' : String(input.inputHash);
  if (!sessionId || !toolName || !inputHash) return null;
  const at = Number.isFinite(input.now) ? Number(input.now) : Date.now();
  sweepAllowances(at);
  const entry = {
    sessionId,
    toolName,
    inputHash,
    denialId: input.denialId === undefined || input.denialId === null ? '' : String(input.denialId),
    at,
  };
  allowances.set(allowanceKey(sessionId, toolName, inputHash), entry);
  return entry;
}

/**
 * The PreToolUse first check — has the EM allowed THIS exact call? The hash is recomputed
 * from `toolInput` with the SAME `inputHashOf` `recordDenial` used, so two spellings of one call match
 * and a different argument is a different call. A match is DELETED before it is returned (one-shot: a
 * second identical call is not auto-allowed — ), and an expired match is dead.
 *
 * The brief spells this `-> boolean`; it returns the consumed ENTRY (truthy) instead, because the hook's
 * reason text names the denial it came from (`lane denial <id>`). Callers that only need the verdict use
 * it as a boolean; a miss is `null` (falsy).
 * @param {{sessionId:string, toolName:string, toolInput?:*, inputHash?:string, now?:number}} input
 * @returns {{sessionId:string, toolName:string, inputHash:string, denialId:string, at:number}|null}
 */
function consumeAllowance(input = {}) {
  const sessionId = input.sessionId === undefined || input.sessionId === null ? '' : String(input.sessionId);
  const toolName = input.toolName === undefined || input.toolName === null ? '' : String(input.toolName);
  if (!sessionId || !toolName) return null;
  // `toolInput` wins when the caller has it (it is the call in hand); an explicit `inputHash` is the
  // fallback for a caller that already hashed it. Neither is invented: no input, no hash, no match.
  const inputHash = input.toolInput !== undefined
    ? inputHashOf(toolName, input.toolInput)
    : (input.inputHash === undefined || input.inputHash === null ? '' : String(input.inputHash));
  if (!inputHash) return null;
  const key = allowanceKey(sessionId, toolName, inputHash);
  const entry = allowances.get(key);
  if (!entry) return null;
  allowances.delete(key);
  const at = Number.isFinite(input.now) ? Number(input.now) : Date.now();
  if (at - entry.at > LANE_DENIAL_ALLOWANCE_TTL_MS) return null; // expired: consumed above, never honoured
  return entry;
}

/**
 * Close ONE open denial — the EM's answer was carried out (allowed, denied, or relaunched).
 * Clears both indexes, drops any allowance minted for the id (a re-answer must not leave a live
 * allowance behind) and any owner-question linkage, and stamps the answer on the returned entry so a
 * caller can report what it closed.
 *
 * Returns the closed entry, or null when no such denial is open (the door turns that into
 * `denial_not_open`).
 * @param {{denialId:string, decision?:string, note?:string, now?:number}} input
 * @returns {object|null}
 */
function answerDenial(input = {}) {
  const denialId = input.denialId === undefined || input.denialId === null ? '' : String(input.denialId);
  if (!denialId) return null;
  const entry = openById.get(denialId);
  if (!entry) return null;
  openById.delete(denialId);
  if (openByTicket.get(entry.ticketId) === entry) openByTicket.delete(entry.ticketId);
  for (const [key, item] of allowances) {
    if (item.denialId === denialId) allowances.delete(key);
  }
  for (const [questionId, ask] of ownerAsks) {
    if (ask.denialId === denialId) ownerAsks.delete(questionId);
  }
  entry.answer = {
    decision: input.decision === undefined || input.decision === null ? null : String(input.decision),
    note: input.note === undefined || input.note === null ? null : String(input.note),
    at: Number.isFinite(input.now) ? Number(input.now) : Date.now(),
  };
  return entry;
}

/**
 * Remember that an owner question was opened FOR one open denial, so its close can be
 * routed back. Keyed by the question id the opener returned.
 * @param {{questionId:string, denialId:string, sessionId:string, toolName:string, inputHash:string
 *   ticketId?:string, programId?:string, slug?:string, at?:number}} input
 * @returns {object|null}
 */
function markOwnerAsked(input = {}) {
  const questionId = input.questionId === undefined || input.questionId === null ? '' : String(input.questionId);
  if (!questionId) return null;
  const record = {
    questionId,
    denialId: input.denialId === undefined || input.denialId === null ? '' : String(input.denialId),
    sessionId: input.sessionId === undefined || input.sessionId === null ? '' : String(input.sessionId),
    toolName: input.toolName === undefined || input.toolName === null ? '' : String(input.toolName),
    inputHash: input.inputHash === undefined || input.inputHash === null ? '' : String(input.inputHash),
    ticketId: input.ticketId === undefined || input.ticketId === null ? '' : String(input.ticketId),
    programId: input.programId === undefined || input.programId === null ? '' : String(input.programId),
    slug: input.slug === undefined || input.slug === null ? '' : String(input.slug),
    at: Number.isFinite(input.at) ? Number(input.at) : Date.now(),
  };
  ownerAsks.set(questionId, record);
  return record;
}

/** The open owner-ask linkage for a question id (the close-back hook's reader), or null. */
function readOwnerAsk(questionId) {
  return ownerAsks.get(String(questionId === undefined || questionId === null ? '' : questionId)) || null;
}

/** Forget one question's linkage (its close has been handled, or the denial was answered another way). */
function clearOwnerAsk(questionId) {
  return ownerAsks.delete(String(questionId === undefined || questionId === null ? '' : questionId));
}

module.exports = {
  recordDenial,
  readOpenDenial,
  openDenialFor,
  openDenialById,
  classifyReason,
  installDenialRouter,
  _resetForTests,
  inputHashOf,
  grantAllowance,
  consumeAllowance,
  answerDenial,
  markOwnerAsked,
  readOwnerAsk,
  clearOwnerAsk,
  KIND_CLASSIFIER,
  KIND_NO_VERDICT,
  KIND_CTM_HOOK,
  DENIAL_ID_PREFIX,
  NO_VERDICT_PREFIX,
  CLASSIFIER_UNAVAILABLE,
  LANE_DENIAL_ALLOWANCE_TTL_MS,
};

'use strict';

// The ONE gate that decides whether a lead may launch a worker on an explicit model/route that
// DIFFERS from its champion (the folded stored pick).
//
// WHY IT EXISTS: a lead passed `route:"anthropic-oauth"` on workers citing a
// "standing privacy rule" the owner never gave, and many different-model overrides went unlogged. `route_reason` is lead-authored prose, so it is not evidence; the only bases that
// count are the owner's OWN words for this call (`owner_words`, attested by the shared
// grants.js#matchOwnerWordsRow over the `productionOwnerEvidence`), an active design rule whose
// words name the model/route, or a champion Memda reports as not servable right now.
//
// A ruling bases the override for every session acting for its program: the EM, each lane, and the
// workers they launch (a worker has no membership row, so its program is its launcher's). Passing
// owner_words never does worse than omitting them: when the transcript attest fails (a compacted
// transcript, words said to the EM), the ruling check still runs, and words that ARE an active ruling's
// words base the override on that ruling.
//
// PLACE: `handleDelegateSession` calls this IMMEDIATELY AFTER `programRouteReasonRefusal` (the
// program's own `route_reason_required` rule keeps its precedence). A `null` answer means "not
// an override that needs a basis" and the launch proceeds unchanged.
//
// PURE-ish by construction: every reader is injectable through `deps`, so the truth table is
// unit-testable with no store, no clock and no I/O. The program readers are self-bound off light
// modules (lib/program/membership.js, lib/program/store-read.js); the owner-words reader is the deps
// bag's `ownerEvidence` — the `productionOwnerEvidence`, bound the same way lib/program/watch.js
// receives it (lib/program/events-wiring.js:726, `ownerEvidence: programsApi.productionOwnerEvidence`).
//
// WHY THE READER IS INJECTED AND NOT REQUIRED. `productionOwnerEvidence` lives in
// lib/api/session-asks.js, whose module graph reaches the program/landing chain
// (… lib/program/watch.js -> lib/program/events.js -> … -> lib/landing/stats.js ->
// tools/test-broker-context.js). The sessions API loads THIS module, so a `require('../api/session-asks')`
// here — even a lazy, function-scoped one — is a static edge that drags 14 further test files onto
// those hubs (`node tools/test-reach-lint.js`: hubFilesOver25Pct 94 > ceiling 93; with the edge cut: 91).
// The production binding is the sessionsApi.configure bag in server/init/14.js.

const { boolFlag } = require('../env-flags');
const {
  normalizeQuoteText, matchOwnerWordsRow: grantsMatchOwnerWordsRow, wholeWordRe, MAX_QUOTE_CHARS,
} = require('../program/grants');
const { programContextFor, resolveProgramDb } = require('../program/membership');
const { getProgram, activeRulings } = require('../program/store-read');

const FLAG = 'CTM_DELEGATE_OVERRIDE_BASIS';

/** The three bases the gate may answer with; the only values `launch_json.routeDecision.basis` takes. */
const BASIS = Object.freeze({
  OWNER_WORDS: 'owner_words',
  RULING: 'ruling',
  CHAMPION_UNSERVABLE: 'champion_unservable',
});

/**
 * The fixed refusal sentence. It gives the ONE next step (omit model/route, or ask) and
 * never offers a "are you sure" path, because the agent receives a verdict, never a vote.
 * @param {{route?:string,model?:string}} champion the champion the call differed from
 * @returns {string}
 */
function OVERRIDE_UNBASED_MESSAGE(champion) {
  return 'This model/route differs from the owner\'s stored delegate pick (' + championLabel(champion) + ') and has no owner basis. '
    + 'Omit model and route. If you think the pick is wrong for this content, ask: a program TL reports to its EM '
    + '(memda_program_report), a lead asks the owner. Do not route around the pick on your own judgment.';
}

/** `route:model`, whichever half exists, else a readable stand-in. PURE. */
function championLabel(champion) {
  const c = champion && typeof champion === 'object' ? champion : {};
  const route = str(c.route);
  const model = str(c.model);
  if (route && model) return `${route}:${model}`;
  return model || route || 'the stored pick';
}

function str(value) {
  return value === null || value === undefined ? '' : String(value).trim();
}

/**
 * FROZEN stoplist: the tokens that are a VENDOR, a FORMAT, or a TIER — never a
 * distinctive family — so they can never carry a model identity on their own. Without this, owner
 * words that merely mention "Claude Code" would base a `claude-sonnet-5` override via the 'claude'
 * token, "go pro" would base `deepseek-v4-pro` via 'pro', and "gpt" would base `gpt-6.1-sol`.
 * Distinctive family words (sonnet, opus, haiku, deepseek, sol, glm, gemini, kimi, ...) stay.
 * Frozen: a NEW vendor/tier token is added here deliberately, never derived at runtime.
 */
const FAMILY_STOPLIST = new Set([
  'claude', 'anthropic', 'openai', 'gpt', 'pro', 'flash', 'mini', 'max', 'lite',
  'turbo', 'preview', 'latest', 'chat', 'instruct', 'fast', 'thinking', 'code',
]);

/**
 * The FAMILY tokens of a model/display string — its alphabetic runs of 3+ characters, lowercased,
 * de-duplicated and filtered through FAMILY_STOPLIST. `claude-sonnet-5` -> ['sonnet'],
 * `deepseek-v4-pro` -> ['deepseek'], `gpt-6.1-sol` -> ['sol']. Short/numeric runs are dropped so a
 * bare "5" can never base anything. PURE.
 */
function familyTokens(text) {
  const out = [];
  for (const token of String(text || '').toLowerCase().split(/[^a-z]+/)) {
    if (token.length >= 3 && !FAMILY_STOPLIST.has(token) && !out.includes(token)) out.push(token);
  }
  return out;
}

/**
 * The lowercased phrases an owner's words may carry to base this override — the chosen model
 * id, its registry display name, every family token of either, and the route id. PURE.
 * @param {{model?:string, route?:string, display?:string}} chosen
 * @returns {string[]}
 */
function overridePhrases({ model, route, display } = {}) {
  const out = [];
  const push = (value) => {
    const phrase = str(value).toLowerCase();
    if (phrase && !out.includes(phrase)) out.push(phrase);
  };
  push(model);
  push(display);
  push(route);
  for (const token of familyTokens(`${str(model)} ${str(display)}`)) push(token);
  return out;
}

/** Does the (already-normalised) owner quote name one of the phrases, whole-word and case-insensitively? PURE. */
function quoteNamesOverride(quote, phrases) {
  const hay = String(quote || '').toLowerCase();
  if (!hay || !Array.isArray(phrases) || !phrases.length) return false;
  return phrases.some((phrase) => phrase && wholeWordRe(phrase).test(hay));
}

/** The chosen pair and the champion are the SAME pair (an empty half equals an absent half). PURE. */
function samePair(chosen, champion) {
  return str(chosen.route) === str(champion.route) && str(chosen.model) === str(champion.model);
}

/** The `row_ref` a matched owner row carries, under either spelling `matchOwnerWordsRow` may return. */
function rowRefOf(row) {
  if (!row || typeof row !== 'object') return null;
  const value = row.row_ref === undefined ? row.rowRef : row.row_ref;
  return value === undefined || value === null || value === '' ? null : String(value);
}

// --- the readers (the caller's door, then the evidence for each basis) ----------------------------

/** The caller's CTM session id through the SAME resolver the route itself uses (the caller door). */
function resolveCaller(deps, body) {
  const resolver = deps && deps.delegateWorker && typeof deps.delegateWorker.resolveParentCtmSessionId === 'function'
    ? deps.delegateWorker.resolveParentCtmSessionId
    : null;
  if (!resolver) return '';
  const resolved = resolver(deps, body.parent_agent_session_id) || {};
  return str(resolved.parent_ctm_session_id);
}

/** The caller's `ctm_sessions.created_at` (the evidence window's floor), or '' when unreadable. */
function sessionCreatedAt(deps, ctmSessionId) {
  try {
    const db = resolveProgramDb(deps);
    const row = db && db.prepare('SELECT created_at FROM ctm_sessions WHERE id = ?').get(String(ctmSessionId));
    return row && row.created_at ? String(row.created_at) : '';
  } catch {
    return ''; // expected: a fixture (or a CTM with no ctm_sessions table) has no row -> the reader answers what it can
  }
}

/** `programs.em_ctm_session_id` for one program, or ''. */
function programEmSessionId(deps, programId) {
  try {
    const db = resolveProgramDb(deps);
    const program = db && getProgram(db, programId);
    return program ? str(program.emCtmSessionId) : '';
  } catch {
    return ''; // expected: no programs table -> no EM session to check
  }
}

/**
 * The tool-visible reader shape, exactly as lib/program/watch.js and lib/program/grants.js take it:
 * `(emSessionId, sinceIso, programId) => Promise<{transcriptRows, programmaticSubmissions}>`.
 * @typedef {(sessionId:string, sinceIso:string, programId:string|null) => Promise<object>} OwnerEvidenceReader
 */

/** How many worker->parent hops `callerProgram` follows before it gives up (a worker of a worker of a lane). */
const MAX_WORKER_HOPS = 3;

/**
 * The program a caller acts for: its own membership row (EM or lane), else — for a delegated worker,
 * which never gets a membership row — the program of the session that launched it, read off
 * `worker_sessions.parent_ctm_session_id` (up to MAX_WORKER_HOPS hops). `null` for a non-program caller.
 * Never throws: an unreadable row is "not a program", exactly like `programContextFor`.
 */
function callerProgram(deps, callerId) {
  let id = str(callerId);
  const seen = new Set();
  for (let hop = 0; id && !seen.has(id) && hop <= MAX_WORKER_HOPS; hop += 1) {
    seen.add(id);
    const context = programContextFor(id, deps);
    if (context) return context;
    id = workerParentOf(deps, id);
  }
  return null;
}

/** `worker_sessions.parent_ctm_session_id` for one worker session, or ''. */
function workerParentOf(deps, ctmSessionId) {
  try {
    const db = resolveProgramDb(deps);
    const row = db && db.prepare('SELECT parent_ctm_session_id FROM worker_sessions WHERE ctm_session_id = ?').get(String(ctmSessionId));
    return row ? str(row.parent_ctm_session_id) : '';
  } catch {
    return ''; // expected: a fixture (or a CTM with no worker_sessions table) has no row -> not a worker
  }
}

/** The lead session's words, plus (for a program lane) its EM session's — both over the lead's window. */
async function readOwnerEvidence(body, deps) {
  const reader = deps && typeof deps.ownerEvidence === 'function' ? deps.ownerEvidence : null;
  const callerId = resolveCaller(deps, body);
  if (!callerId) throw new Error('delegate_override_basis: the caller session could not be resolved');
  // A process that wired no reader cannot attest the quote, so the read is UNAVAILABLE — never an
  // allow, and never a silent "no evidence" either (that would answer quote_not_found for a quote the
  // owner did type). The production bag supplies it (server/init/14.js); the route tests inject fakes.
  if (!reader) throw new Error('delegate_override_basis: deps.ownerEvidence is not injected (no owner-evidence reader to attest with)');
  const sinceIso = sessionCreatedAt(deps, callerId);
  const program = callerProgram(deps, callerId);
  const programId = program ? program.programId : null;
  const lead = await reader(callerId, sinceIso, programId);
  if (!programId) return lead;
  const emId = programEmSessionId(deps, programId);
  if (!emId || emId === callerId) return lead;
  const em = await reader(emId, sinceIso, programId);
  return {
    transcriptRows: [...rowsOf(lead), ...rowsOf(em)],
    programmaticSubmissions: [...subsOf(lead), ...subsOf(em)],
  };
}

function rowsOf(evidence) {
  return evidence && Array.isArray(evidence.transcriptRows) ? evidence.transcriptRows : [];
}

function subsOf(evidence) {
  return evidence && Array.isArray(evidence.programmaticSubmissions) ? evidence.programmaticSubmissions : [];
}

/**
 * The active design rules whose scope is this program (or global) — `[]` for a non-program
 * caller, because the gate bases an override on a ruling *in the lead's program*.
 */
function defaultRulingsFor(deps) {
  return (programId) => {
    if (!programId) return [];
    const db = resolveProgramDb(deps);
    if (!db) return [];
    // `activeRulings` already reads through `toRulingRow` (camelCase fields); the matcher below
    // accepts either spelling so an injected snake_case fixture reads the same way.
    return activeRulings(db, [String(programId), 'global']);
  };
}

// --- the gate ------------------------------------------------------------------------------------

/**
 * The gate. Returns `null` when the call needs no basis — the flag is off, the call was not
 * an explicit override, no champion was reported, or the explicit pair EQUALS the champion.
 * @param {object} body the POST /api/sessions/delegate body (route_source, route, model, champion_*)
 * @param {object} deps the route's deps ({delegateWorker, dbModule}) + optional injected readers
 * @returns {Promise<null
 *   | {status:409, error:'override_unbased', message:string, champion:{route,model}, basis_reason:string}
 *   | {status:503, error:'override_evidence_unavailable', cause:string}
 *   | {basis:'owner_words'|'ruling'|'champion_unservable', basis_ref:string|null}>}
 */
async function delegateOverrideBasis(body, deps = {}) {
  if (!boolFlag(FLAG, true)) return null;
  const b = body && typeof body === 'object' ? body : {};
  if (str(b.route_source) !== 'explicit') return null;
  const champion = { route: str(b.champion_route), model: str(b.champion_model) };
  // No champion was reported (an older Memda, or a call that never ran the fold): there is nothing to
  // compare against, and this gate never invents one.
  if (!champion.route && !champion.model) return null;
  const chosen = { route: str(b.route), model: str(b.model) };
  if (samePair(chosen, champion)) return null;

  const refuse = (basisReason) => ({
    status: 409, error: 'override_unbased', message: OVERRIDE_UNBASED_MESSAGE(champion), champion, basis_reason: basisReason,
  });

  // The champion cannot be served right now, so the override IS the champion's remedy. No
  // evidence read happens on this path, so a broken reader can never turn it into a 503.
  if (b.champion_servable === false) return { basis: BASIS.CHAMPION_UNSERVABLE, basis_ref: null };

  const ownerWords = str(b.owner_words).slice(0, MAX_QUOTE_CHARS);
  const display = typeof deps.registryDisplay === 'function' ? deps.registryDisplay(chosen.model) : '';
  const phrases = overridePhrases({ model: chosen.model, route: chosen.route, display });
  // What the owner-words path answered when it did NOT base the override. Passing owner_words must never
  // do worse than omitting them, so a failed transcript attest (a compacted transcript, words said to the
  // EM) falls through to the ruling check below; this answer is returned only when no ruling bases it.
  let ownerWordsFailure = null;
  if (ownerWords) {
    const quoteNorm = normalizeQuoteText(ownerWords);
    let evidence = null;
    try {
      evidence = await readOwnerEvidence(b, deps);
    } catch (error) {
      // An evidence read that throws is never an allow (the same fail-closed rule the owner-words check uses).
      ownerWordsFailure = { status: 503, error: 'override_evidence_unavailable', cause: (error && error.code) || (error && error.name) || 'unknown' };
    }
    if (evidence) {
      const match = grantsMatchOwnerWordsRow({
        transcriptRows: rowsOf(evidence),
        programmaticSubmissions: subsOf(evidence),
        quoteNorm,
      });
      if (!match.ok) ownerWordsFailure = refuse(match.reason);
      else if (!quoteNamesOverride(quoteNorm, phrases)) ownerWordsFailure = refuse('quote_names_no_model');
      else return { basis: BASIS.OWNER_WORDS, basis_ref: rowRefOf(match.row) };
    }
  }

  let rulings = [];
  try {
    const rulingReader = typeof deps.rulingsFor === 'function' ? deps.rulingsFor : defaultRulingsFor(deps);
    const callerId = resolveCaller(deps, b);
    const program = callerId ? callerProgram(deps, callerId) : null;
    rulings = rulingReader(program ? program.programId : null) || [];
  } catch (error) {
    return ownerWordsFailure
      || { status: 503, error: 'override_evidence_unavailable', cause: (error && error.code) || (error && error.name) || 'unknown' };
  }
  const named = (Array.isArray(rulings) ? rulings : []).filter((row) => row && quoteNamesOverride(rulingText(row), phrases));
  // The owner's words ARE an active ruling of the caller's program: the ruling is the record of them, so
  // it bases the override even after the transcript that held them was compacted away.
  const quoted = ownerWords ? named.find((row) => quoteInRuling(ownerWords, rulingText(row))) : null;
  const ruling = quoted || named[0];
  if (!ruling) return ownerWordsFailure || refuse('no_basis');
  const id = ruling.id === undefined || ruling.id === null ? '' : String(ruling.id);
  return { basis: BASIS.RULING, basis_ref: id || null };
}

/** A ruling row's verbatim text under either spelling (store rows are camelCase, fixtures may be snake_case). */
function rulingText(row) {
  return row.textVerbatim === undefined ? row.text_verbatim : row.textVerbatim;
}

/** The (normalised, case-folded) owner words are the ruling's words, or a contiguous part of them. PURE. */
function quoteInRuling(ownerWords, text) {
  const quote = normalizeQuoteText(ownerWords).toLowerCase();
  const ruling = normalizeQuoteText(text).toLowerCase();
  return Boolean(quote && ruling && ruling.includes(quote));
}

module.exports = {
  FLAG, BASIS, OVERRIDE_UNBASED_MESSAGE, championLabel,
  wholeWordRe, familyTokens, overridePhrases, quoteNamesOverride, quoteInRuling,
  delegateOverrideBasis,
};

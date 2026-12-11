'use strict';

// CTM's "no real-life examples" exception GATE, plus the one value fingerprint
// both sides hash with (re-exported from @memda/shared/real-life-approval-key so there is exactly one
// implementation).
//
// THE RULE THIS ENFORCES. The repository standing rule is that tests and code never use real-life
// examples unless the user approved ONE specific example in their own words. Only CTM may mint such an
// approval, and only on one of two bases:
//   1. owner_words — the words appear as a HUMAN row in the CALLER's own transcript (never a programmatic
//      submission), and they name the file or the value;
//   2. ruling      — an active program ruling of the caller's program whose VERBATIM text names the file
//      or the value.
// TIGHTENED: naming a FILE is not enough — "please fix
// tests/a.test.js" must never approve every real-life value in that file. For BOTH bases the words
// must either CONTAIN the value (a 1..4-token window hashing to the requested `value_sha256`), or name
// the file AND carry an approval-intent term as a whole word (`APPROVAL_INTENT_TERMS`).
// An agent can never self-approve: there is no pragma, env var, --force or agent-writable allow file, and
// this module NEVER reads a caller identity out of the body — the route passes the bearer-resolved caller
// in through `deps.callerSessionId`.
//
// PURE-ish by construction: every reader is injectable through `deps`, exactly the shape
// lib/session-create/delegate-override-basis.js uses, so the truth table is unit-testable with no store,
// no clock and no I/O.
//
// WHY THE EVIDENCE READER IS INJECTED, NOT REQUIRED. `productionOwnerEvidence` lives in
// lib/api/session-asks.js, whose module graph reaches the program/landing chain (… lib/program/watch.js ->
// lib/program/events.js -> … -> lib/landing/stats.js -> tools/test-broker-context.js). A
// `require('../api/session-asks')` here — even function-scoped — is a static edge that drags further test
// files onto those hubs (node tools/test-reach-lint.js). The production binding is a configure bag
// (lib/program/events-wiring.js), bound the same way lib/program/watch.js receives it.

const { valueSha256Of } = require('@memda/shared/real-life-approval-key');
const {
  normalizeQuoteText, matchOwnerWordsRow: grantsMatchOwnerWordsRow, wholeWordRe, MAX_QUOTE_CHARS,
} = require('../program/grants');
const { programContextFor, resolveProgramDb } = require('../program/membership');
const { getProgram, activeRulings } = require('../program/store-read');

/** The closed set of families an approval may name. Exported so the lint client and the tests share one truth. */
const FAMILIES = Object.freeze(['people', 'place', 'event', 'business', 'transcript', 'money', 'private']);

/** The exact shape of a value fingerprint (lowercase hex sha256). */
const VALUE_SHA256_RE = /^[0-9a-f]{64}$/;

/** The maximum number of whitespace-token windows `quoteNamesExample` hashes when matching the value. */
const EXAMPLE_WINDOW_TOKENS = 4;

/**
 * The CLOSED list of approval-intent terms. LEAD DECISION: naming a file is
 * not, by itself, an approval — "please fix tests/a.test.js" must never approve every real-life value
 * in that file. A quote that names the file therefore also has to carry one of these terms AS A WHOLE
 * WORD (`wholeWordRe`) before it approves anything. Matching a VALUE directly (a 1..4-token window
 * that hashes to the requested `value_sha256`) needs no intent term: the owner quoted the value itself.
 * The list is a positive, closed set: it matches, and nothing else does (`'okayish'`/`'allowance'` do
 * not, because the term must be bounded by non-alphanumerics).
 */
const APPROVAL_INTENT_TERMS = Object.freeze([
  'approve', 'approved', 'approves',
  'allow', 'allowed',
  'ok', 'okay',
  'fine', 'keep',
  'permit', 'permitted',
  'can use', 'may use',
]);

function str(value) {
  return value === null || value === undefined ? '' : String(value).trim();
}

function causeOf(error) {
  return (error && error.code) || (error && error.name) || 'unknown';
}

/** The rel-path basename (`a/b/c.txt` -> `c.txt`), or ''. */
function basenameOf(relPath) {
  const parts = str(relPath).split(/[\\/]/).filter(Boolean);
  return parts.length ? parts[parts.length - 1] : '';
}

/** The `row_ref` a matched owner row carries, under either spelling `matchOwnerWordsRow` may return. */
function rowRefOf(row) {
  if (!row || typeof row !== 'object') return null;
  const value = row.row_ref === undefined ? row.rowRef : row.row_ref;
  return value === undefined || value === null || value === '' ? null : String(value);
}

/** The verbatim text of a ruling row, under either the camelCase or the snake_case spelling. */
function rulingTextOf(row) {
  if (!row || typeof row !== 'object') return '';
  return row.textVerbatim === undefined ? row.text_verbatim : row.textVerbatim;
}

/** The id of a ruling row, or null. */
function rulingIdOf(row) {
  const id = row && row.id;
  return id === undefined || id === null || id === '' ? null : String(id);
}

/**
 * Every whitespace-token window of 1..maxTokens consecutive tokens, as the ORIGINAL substring (so a
 * value that carries internal punctuation — `example.com` — is hashed exactly as written). PURE.
 * @param {string} text the normalised quote
 * @param {number} [maxTokens]
 * @returns {string[]}
 */
function exampleWindows(text, maxTokens = EXAMPLE_WINDOW_TOKENS) {
  const source = str(text);
  const tokens = [...source.matchAll(/\S+/g)];
  const windows = [];
  for (let n = 1; n <= maxTokens; n += 1) {
    for (let i = 0; i + n <= tokens.length; i += 1) {
      const start = tokens[i].index;
      const end = tokens[i + n - 1].index + tokens[i + n - 1][0].length;
      windows.push(source.slice(start, end));
    }
  }
  return windows;
}

/** Does the (lowercased) quote carry an approval-intent term as a WHOLE WORD? PURE. */
function hasApprovalIntent(hayLower) {
  const hay = str(hayLower);
  if (!hay) return false;
  return APPROVAL_INTENT_TERMS.some((term) => wholeWordRe(term).test(hay));
}

/** Does the (lowercased) quote NAME the file — the full relative path, or the basename as a whole word? PURE. */
function namesFile(hayLower, example = {}) {
  const hay = str(hayLower);
  if (!hay) return false;
  const rel = str(example.path).toLowerCase();
  if (rel && hay.includes(rel)) return true;
  const base = str(example.basename === undefined ? basenameOf(example.path) : example.basename).toLowerCase();
  return Boolean(base) && wholeWordRe(base).test(hay);
}

/**
 * TIGHTENED: does the normalised quote NAME this example?
 * Naming the file alone is NOT enough. The quote passes when EITHER
 *   (a) it CONTAINS the value — a 1..4-token window whose `valueSha256Of` equals `valueSha256`; or
 *   (b) it NAMES the file (the full relative path, or the basename as a whole word) AND carries an
 *       approval-intent term as a whole word (`APPROVAL_INTENT_TERMS`).
 * Otherwise it does not name the example — so a bare "please fix <path>" never approves a value in it.
 * PURE.
 * @param {string} quoteNorm the already-normalised quote (`normalizeQuoteText`)
 * @param {{path?:string, basename?:string, valueSha256?:string}} example
 * @returns {boolean}
 */
function quoteNamesExample(quoteNorm, example = {}) {
  const raw = str(quoteNorm);
  if (!raw) return false;
  const hash = str(example.valueSha256).toLowerCase();
  if (hash && exampleWindows(raw).some((window) => valueSha256Of(window) === hash)) return true;
  const hay = raw.toLowerCase();
  return namesFile(hay, example) && hasApprovalIntent(hay);
}

/**
 * Validate the request fields a POST/revoke body carries. PURE.
 * `owner_words` is OPTIONAL: a non-empty value selects the owner_words basis; an absent or empty value
 * selects the ruling basis. When present it must be a string of at most MAX_QUOTE_CHARS characters.
 * @param {object} body
 * @returns {{ok:true, fields:{repo_root,path,family,value_sha256,owner_words:string}}|{ok:false, field:string}}
 */
function validateApprovalRequest(body) {
  const b = body && typeof body === 'object' ? body : {};
  const repoRoot = str(b.repo_root);
  const relPath = str(b.path);
  const family = str(b.family);
  const valueSha256 = str(b.value_sha256);
  if (!repoRoot) return { ok: false, field: 'repo_root' };
  if (!relPath || relPath.startsWith('/') || relPath.split(/[\\/]/).includes('..')) return { ok: false, field: 'path' };
  if (!FAMILIES.includes(family)) return { ok: false, field: 'family' };
  if (!VALUE_SHA256_RE.test(valueSha256)) return { ok: false, field: 'value_sha256' };
  const rawWords = b.owner_words;
  if (rawWords !== undefined && rawWords !== null && typeof rawWords !== 'string') return { ok: false, field: 'owner_words' };
  const ownerWords = str(rawWords);
  if (ownerWords.length > MAX_QUOTE_CHARS) return { ok: false, field: 'owner_words' };
  return { ok: true, fields: { repo_root: repoRoot, path: relPath, family, value_sha256: valueSha256, owner_words: ownerWords } };
}

// --- the readers (the caller door, then the evidence for each basis) ------------------------------

/** The bearer-resolved caller the route stamped in; this module NEVER reads it from the body. */
function callerSessionIdOf(deps) {
  return deps && deps.callerSessionId !== undefined && deps.callerSessionId !== null ? str(deps.callerSessionId) : '';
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

function rowsOf(evidence) {
  return evidence && Array.isArray(evidence.transcriptRows) ? evidence.transcriptRows : [];
}

function subsOf(evidence) {
  return evidence && Array.isArray(evidence.programmaticSubmissions) ? evidence.programmaticSubmissions : [];
}

/**
 * The caller's words, plus (for a program lane) its EM session's — both over the caller's window.
 * A missing caller, or a process that wired no reader, THROWS (which the gate answers 503): a missing
 * reader is never an allow and never a silent "no evidence".
 */
async function readOwnerEvidence(deps) {
  const reader = deps && typeof deps.ownerEvidence === 'function' ? deps.ownerEvidence : null;
  const callerId = callerSessionIdOf(deps);
  if (!callerId) throw new Error('real_life_approvals: the caller session could not be resolved');
  if (!reader) throw new Error('real_life_approvals: deps.ownerEvidence is not injected (no owner-evidence reader to attest with)');
  const sinceIso = sessionCreatedAt(deps, callerId);
  const program = programContextFor(callerId, deps);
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

/** The active design rules whose scope is this program (or global) — `[]` for a non-program caller. */
function defaultRulingsFor(deps) {
  return (programId) => {
    if (!programId) return [];
    const db = resolveProgramDb(deps);
    if (!db) return [];
    return activeRulings(db, [String(programId), 'global']);
  };
}

/** The caller's program's active rulings, through the injected reader or the store default. */
async function readRulings(deps) {
  const callerId = callerSessionIdOf(deps);
  if (!callerId) return [];
  const program = programContextFor(callerId, deps);
  const programId = program ? program.programId : null;
  const reader = typeof deps.rulingsFor === 'function' ? deps.rulingsFor : defaultRulingsFor(deps);
  return reader(programId) || [];
}

// --- the gate ------------------------------------------------------------------------------------

function refuse(reason) {
  return { ok: false, status: 409, error: 'approval_unbased', reason };
}

/** basis 1: the owner's own words in the caller's transcript. */
async function ownerWordsBasis(fields, deps) {
  let evidence;
  try {
    evidence = await readOwnerEvidence(deps);
  } catch (error) {
    // fail-closed: an evidence read that throws is a REFUSAL, never an allow
    return { ok: false, status: 503, error: 'approval_evidence_unavailable', cause: causeOf(error) };
  }
  const match = grantsMatchOwnerWordsRow({
    transcriptRows: rowsOf(evidence),
    programmaticSubmissions: subsOf(evidence),
    quoteNorm: normalizeQuoteText(fields.owner_words),
  });
  if (!match.ok) return refuse(match.reason);
  if (!quoteNamesExample(normalizeQuoteText(fields.owner_words), { path: fields.path, valueSha256: fields.value_sha256 })) {
    return refuse('quote_names_no_example');
  }
  return { ok: true, basis: 'owner_words', basis_ref: rowRefOf(match.row), fields };
}

/** basis 2: an active program ruling of the caller's program naming the example. */
async function rulingBasis(fields, deps) {
  let rulings;
  try {
    rulings = await readRulings(deps);
  } catch (error) {
    return { ok: false, status: 503, error: 'approval_evidence_unavailable', cause: causeOf(error) };
  }
  const ruling = (Array.isArray(rulings) ? rulings : []).find((row) => row
    && quoteNamesExample(normalizeQuoteText(rulingTextOf(row)), { path: fields.path, valueSha256: fields.value_sha256 }));
  if (!ruling) return refuse('no_basis');
  // Basis 2 COPIES the ruling's verbatim text into owner_words (the column is NOT NULL and records
  // the words that justified the approval), capped at the shared MAX_QUOTE_CHARS the POST body is capped at.
  const rulingText = normalizeQuoteText(rulingTextOf(ruling)).slice(0, MAX_QUOTE_CHARS);
  return { ok: true, basis: 'ruling', basis_ref: rulingIdOf(ruling), fields: { ...fields, owner_words: rulingText } };
}

/**
 * The gate. Basis order: owner_words first (the caller's transcript, then the EM's), then the active
 * rulings of the caller's program. Returns the discriminated result the route maps to an HTTP status.
 * @param {object} body the POST /api/real-life/approvals body
 * @param {{callerSessionId:string, ownerEvidence?:Function, rulingsFor?:Function, db?:object, dbModule?:object}} deps
 * @returns {Promise<
 *   | {ok:true, basis:'owner_words'|'ruling', basis_ref:string|null, fields:object}
 *   | {ok:false, status:400, error:'invalid_request', field:string}
 *   | {ok:false, status:409, error:'approval_unbased', reason:string}
 *   | {ok:false, status:503, error:'approval_evidence_unavailable', cause:string}>}
 */
async function approvalBasis(body, deps = {}) {
  const validated = validateApprovalRequest(body);
  if (!validated.ok) return { ok: false, status: 400, error: 'invalid_request', field: validated.field };
  const fields = validated.fields;
  return fields.owner_words ? ownerWordsBasis(fields, deps) : rulingBasis(fields, deps);
}

module.exports = {
  FAMILIES,
  VALUE_SHA256_RE,
  EXAMPLE_WINDOW_TOKENS,
  APPROVAL_INTENT_TERMS,
  valueSha256Of,
  basenameOf,
  normalizeQuoteText,
  wholeWordRe,
  hasApprovalIntent,
  namesFile,
  quoteNamesExample,
  exampleWindows,
  validateApprovalRequest,
  approvalBasis,
};

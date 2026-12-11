'use strict';

// The two revision judge prompts and their parsers. PURE by contract -- no I/O, no
// clock, no LLM, no state -- exactly like lib/source-check.js, so the whole classification contract
// can be tested with literal replies (tests-integration/source-check-run.test.js).
//
// The instruction strings are copied BYTE-FOR-BYTE from the measurement harness
// (REVISION_SCOPE_INSTRUCTION_V1 / NEW_CLAIM_INSTRUCTION_V1)
// measured exactly these bytes (scope precision 0.9706 in all 3 runs; claim precision 0.4211), so a
// paraphrase without a re-probe would invalidate the numbers. tests-integration/source-check-run.test.js
// pins both by sha256.
//
// Quote verification is CODE's job, never the judge's word: a target whose quote is not found
// in FEEDBACK is dropped, and a claim clears only when the judge says `supported: true` AND the quote
// is found in the pool it NAMED. Both use lib/source-check.js's own `verifyQuote`, not a
// second copy.

const { verifyQuote } = require('./source-check');

// Verbatim (REVISION_SCOPE_INSTRUCTION_V1). Precision 0.9706 (all 3 runs) -> blocking,
// set by REVISION_SCOPE_SEVERITY in lib/revision-diff.js.
const REVISION_SCOPE_INSTRUCTION = `You check whether an OWNER's FEEDBACK asks for each change made to a draft, and nothing more.
You are given the DRAFT as numbered units, then the FEEDBACK the owner wrote about it.
Return ONLY a JSON object, no prose, with this shape:
{"targets":[{"unit":<integer index of the draft unit the feedback is about>,"intent":"edit"|"delete"|"move"|"split"|"merge","quote":"<words copied verbatim from FEEDBACK>"}],
 "adds":<integer count of new units the feedback asks to add>,
 "global":["structure"|"order"|"tone"|"length"|"all"]}
Rules:
- The feedback names a unit by TOPIC or by describing it, rarely by quoting it. Judge what the owner MEANS, not shared words.
- "targets" lists only units the feedback is about. "intent" is what the feedback asks for that unit: "edit" (change its wording), "delete" (remove it), "move" (reposition it), "split" (break it into more than one unit), "merge" (join it with another).
- "quote" MUST be copied word-for-word from FEEDBACK; use the shortest span that shows the request. A target whose quote is not found in FEEDBACK is discarded, so never invent one.
- "adds" counts the new units the feedback explicitly asks to add (for example a fact the owner supplies). It is 0 when the feedback asks for no addition.
- "global" lists only requests about the whole draft rather than one unit: "structure" (reorganise), "order" (reorder), "tone" (change the voice), "length" (make it shorter or longer), "all" (any change is acceptable). Use [] when there is none.
- When the feedback asks for nothing, return {"targets":[],"adds":0,"global":[]}.`;

// Verbatim (NEW_CLAIM_INSTRUCTION_V1). Precision 0.4211 (< 0.8) -> advisory,
// set by CLAIM_SEVERITY below.
const NEW_CLAIM_INSTRUCTION = `You check whether each NEW or CHANGED sentence in a REVISION is supported by the premises its writer had.
The REVISION units come after three premise pools: PREVIOUS (the draft the owner last saw), OWNER (the owner's own words) and SOURCES (documents that were read).
Return ONLY a JSON object, no prose, with this shape:
{"claims":[{"unit":<the index shown for the unit>,"text":"<the unit, verbatim>","supported":true|false,"pool":"previous"|"owner"|"source"|"none","quote":"<words copied verbatim from the named pool, at most 200 characters, or empty>"}]}
Rules:
- Return exactly one entry for every REVISION unit given, in the order given.
- "supported" is true only when a premise already states the unit's fact. A unit that introduces a fact no premise states is false.
- "pool" names where support comes from: "previous", "owner", "source", or "none" when nothing supports it.
- Prefer "previous" when the previous draft already states the fact, even if the revision reworded it.
- "quote" MUST be copied word-for-word from the pool you name, at most 200 characters. Leave it empty when "supported" is false. A quote not found in its pool does not count.`;

// The claim judge measured at precision 0.4211 (all 3 runs, below the 0.8 blocking bar), so
// its finding ships ADVISORY. The one place a future re-probe flips it.
const CLAIM_SEVERITY = 'advisory';

const SCOPE_INTENTS = new Set(['edit', 'delete', 'move', 'split', 'merge']);
const SCOPE_GLOBALS = new Set(['structure', 'order', 'tone', 'length', 'all']);
const CLAIM_POOLS = new Set(['previous', 'owner', 'source', 'none']);

function asArray(value) {
  return Array.isArray(value) ? value : [];
}

/**
 * A quote counts only when CODE finds it in one of the pool strings. Delegates the
 * whitespace-normalised search to lib/source-check.js's `verifyQuote` (its passages are `{text}`),
 * so the rule lives in exactly one place.
 */
function quoteIn(quote, poolTexts) {
  return verifyQuote(quote, asArray(poolTexts).map((text) => ({ text }))).verified;
}

/** The first "{" to the last "}", as lib/source-check.js parseJudgeResult. null when unreadable. */
function parseJsonObject(text) {
  const body = typeof text === 'string' ? text : '';
  const start = body.indexOf('{');
  const end = body.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  let parsed;
  try {
    parsed = JSON.parse(body.slice(start, end + 1));
  } catch {
    return null; // HANDLE: an unparseable reply is "the judge could not be read", never a throw.
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  return parsed;
}

/**
 * parseScope: { targets, adds, global, dropped } | null. Unit indices outside [0, unitCount) and
 * intents or globals outside the closed vocabulary are DROPPED here (a reply that names a
 * unit index out of range is ignored), and a target whose quote `verifyQuote` cannot find in the
 * feedback is dropped (a forged quote never scopes). The drop counts are returned for diagnostics.
 */
function parseScope(text, unitCount, feedback) {
  const parsed = parseJsonObject(text);
  if (!parsed) return null;
  const targets = [];
  let droppedRange = 0;
  let droppedIntent = 0;
  let droppedQuote = 0;
  for (const raw of asArray(parsed.targets)) {
    const unit = raw && typeof raw.unit === 'number' ? raw.unit : NaN;
    if (!Number.isInteger(unit) || unit < 0 || unit >= unitCount) { droppedRange += 1; continue; }
    const intent = String(raw && raw.intent == null ? '' : raw.intent);
    if (!SCOPE_INTENTS.has(intent)) { droppedIntent += 1; continue; }
    const quote = String(raw && raw.quote == null ? '' : raw.quote);
    if (!quoteIn(quote, [feedback])) { droppedQuote += 1; continue; }
    targets.push({ unit, intent, quote });
  }
  const global = asArray(parsed.global).map((g) => String(g)).filter((g) => SCOPE_GLOBALS.has(g));
  const addsRaw = parsed.adds;
  const adds = Number.isFinite(Number(addsRaw)) && Number(addsRaw) > 0 ? Math.trunc(Number(addsRaw)) : 0;
  return { targets, adds, global, dropped: { range: droppedRange, intent: droppedIntent, quote: droppedQuote } };
}

/**
 * parseClaims: { claims } | null. Keeps the judge's entries verbatim, except that when `unitCount` is
 * a non-negative integer every claim whose `unit` is not an integer in [0, unitCount) is DROPPED (
 * an out-of-range unit index is ignored). Verification happens in memory/revision-check-run.js, which
 * knows the pools.
 */
function parseClaims(text, unitCount = null) {
  const parsed = parseJsonObject(text);
  if (!parsed) return null;
  const inRange = Number.isInteger(unitCount) && unitCount >= 0;
  const claims = [];
  for (const raw of asArray(parsed.claims)) {
    const unit = raw && typeof raw.unit === 'number' ? raw.unit : NaN;
    if (inRange && (!Number.isInteger(unit) || unit < 0 || unit >= unitCount)) continue;
    claims.push({
      unit,
      text: String(raw && raw.text == null ? '' : raw.text),
      supported: raw && raw.supported === true,
      pool: String(raw && raw.pool == null ? '' : raw.pool),
      quote: String(raw && raw.quote == null ? '' : raw.quote),
    });
  }
  return { claims };
}

/** Units numbered 0..n-1, the feedback inside <FEEDBACK> (data cannot be read as instruction). */
function buildScopePrompt({ units, feedback, instruction = REVISION_SCOPE_INSTRUCTION }) {
  const numbered = asArray(units).map((unit, index) => `[${index}] ${unit}`).join('\n');
  return `${instruction}\n\n<DRAFT_UNITS>\n${numbered}\n</DRAFT_UNITS>\n\n<FEEDBACK>\n${String(feedback == null ? '' : feedback)}\n</FEEDBACK>`;
}

/** The three labelled pools first, then the changed units inside <UNITS>. */
function buildClaimPrompt({
  changedUnits, previousDraft, ownerPassages, sourcePassages,
  instruction = NEW_CLAIM_INSTRUCTION,
}) {
  const previous = String(previousDraft == null ? '' : previousDraft);
  const owner = asArray(ownerPassages).map((p, i) => `[owner ${i}]\n${p}`).join('\n\n');
  const sources = asArray(sourcePassages).map((p, i) => `[source ${i}]\n${p}`).join('\n\n');
  const units = asArray(changedUnits).map((u) => `[${u.unit}] ${u.text}`).join('\n');
  return `${instruction}\n\n<PREVIOUS>\n${previous}\n</PREVIOUS>\n\n<OWNER>\n${owner}\n</OWNER>`
    + `\n\n<SOURCES>\n${sources}\n</SOURCES>\n\n<UNITS>\n${units}\n</UNITS>`;
}

module.exports = {
  REVISION_SCOPE_INSTRUCTION,
  NEW_CLAIM_INSTRUCTION,
  CLAIM_SEVERITY,
  SCOPE_INTENTS,
  SCOPE_GLOBALS,
  CLAIM_POOLS,
  parseScope,
  parseClaims,
  buildScopePrompt,
  buildClaimPrompt,
  quoteIn,
};

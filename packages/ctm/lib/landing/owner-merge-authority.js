'use strict';

// The PURE authority for an
// owner-directed direct merge.
//
// A merge into the landing target is authorized by the OWNER'S OWN WORDS, nothing else: not an ask,
// not a reply, not a lane message, not a grant, and never the agent's own text (OWASP LLM06 — the
// authorization decision is CTM's, taken against CTM's own transcript and ledger).
//
// The human / programmatic-match logic is NOT re-implemented here: `grants.attestOwnerWords` is
// called with `action:'other'` and `target:{description: quote}`, so its target-naming rule
// (`quoteNamesTarget('other')`) is true BY CONSTRUCTION and only its human + programmatic checks
// decide (it reuses the one attestation the guard already ships). This module adds exactly two things on
// top: the merge verb, and the "the quote must name the branch" rule for `--branch`.
//
// Pure: no store, no clock, no I/O. The caller supplies the evidence window and the rows.

const { attestOwnerWords, normalizeQuoteText } = require('../program/grants');

// The verb that makes the sentence an ORDER to merge. A quote without one ("go ahead", "yes",
// "ok") is not an owner-directed merge — the same refusal shape the grant path carries
// (`actionVerbPresent`, grants.js), which refuses a bare "yes".
const MERGE_VERB_RE = /(?:^|[^a-z])(merge|merged|land|fast-forward|ff)(?:[^a-z]|$)/i;

/**
 * Attest the owner's own words as an owner-directed merge order. The reason order is the
 * order the checks run: quote_missing → merge_verb_missing → the shared attestation's own answer
 * (quote_not_found | not_human | programmatic_match) → branch_not_named.
 *
 * @param {object} input
 * @param {string} input.quote the owner's claimed words
 * @param {string|null} [input.branch] a branch the caller named INSTEAD of the session worktree's
 *   own checkout (`--branch`); when present the quote must contain it. Absent/null means
 *   "the worktree's branch", which needs no naming rule.
 * @param {Array} [input.transcriptRows] [{text, at, provenance, row_ref}] for the calling session
 * @param {Array} [input.programmaticSubmissions] [{text|preview|textHash, at}] for the same session
 * @returns {{ok:true, row_ref:string|null, at:string|null}
 *   | {ok:false, reason:'quote_missing'|'quote_not_found'|'not_human'|'programmatic_match'|'merge_verb_missing'|'branch_not_named'}}
 */
function attestOwnerMerge(input = {}) {
  const quote = normalizeQuoteText(input && input.quote);
  if (!quote) return { ok: false, reason: 'quote_missing' };
  if (!MERGE_VERB_RE.test(quote)) return { ok: false, reason: 'merge_verb_missing' };
  // Everything human/programmatic stays grants.js's answer. `action:'other'` +
  // `target:{description: quote}` makes its `quoteNamesTarget` arm true by construction, so the only
  // reasons it can return here are the three this feature is about.
  const verdict = attestOwnerWords({
    quote,
    action: 'other',
    target: { description: quote },
    transcriptRows: input.transcriptRows,
    programmaticSubmissions: input.programmaticSubmissions,
  });
  if (!verdict || verdict.ok !== true) {
    return { ok: false, reason: (verdict && verdict.reason) || 'quote_not_found' };
  }
  // Naming ANOTHER branch is only allowed when the owner's words name it. The worktree's own
  // branch (branch absent/null) needs no such rule.
  const branch = typeof input.branch === 'string' ? input.branch.trim() : '';
  if (branch && !quote.toLowerCase().includes(branch.toLowerCase())) {
    return { ok: false, reason: 'branch_not_named' };
  }
  return {
    ok: true,
    row_ref: verdict.row_ref === undefined ? null : verdict.row_ref,
    at: verdict.at === undefined ? null : verdict.at,
  };
}

module.exports = { attestOwnerMerge, MERGE_VERB_RE };

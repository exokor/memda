'use strict';

// The renewal surface —
// the switch, the idle window, the open-ended vocabulary + matcher, and the two PURE predicates the
// grant row and the owner's PENDING card ask.
//
// WHY IT IS A LEAF. lib/program/grants.js is at its file-size ceiling (lint/file-size.config.json), and
// push-guard.js imports `isStandingTarget` from it, so these pieces move out rather than grow it. This
// module requires ONLY ../env-flags and ./owner-words-match, so it can never require grants.js or
// push-guard.js and can never close a cycle. grants.js requires it and RE-EXPORTS every name below, so
// no caller changes.
//
// * `isRenewableStanding(row)` — over an ATTESTED row (the check/consume answer).
// * `renewsOnApproval(row)` — the same question over a PENDING row, which has no attestation yet
// "if the owner approves this, it will renew on use". The owner's card (public/js/core/grant-card.js)
//     shows its no-end-date line only when the row it was handed carries `renews_on_use === true`.

const { boolFlag } = require('../env-flags');
// The ONE text normalizer the owner-words match already uses; a leaf that requires only `node:crypto`.
const { normalizeQuoteText } = require('./owner-words-match');

// "a renewable standing go slides on use" — OFF, every standing row keeps
// today's fixed expiry and use count, and nothing about its state changes on a consume.
const STANDING_RENEWAL_FLAG = 'CTM_PROGRAM_STANDING_RENEWAL';

function standingRenewalEnabled() {
  return boolFlag(STANDING_RENEWAL_FLAG, true);
}

// The IDLE window a renewable row is slid to on each use — the same 7 d as grants.js's
// STANDING_MAX_TTL_MS (which stays there as the first-window ceiling). Spelled as its own literal so
// this leaf never requires grants.js; the two constants must stay equal. A renewable row not used for
// this long expires through the store's lazy path; there is no absolute cap (a renewable row may be
// reused at any time).
const STANDING_RENEW_IDLE_MS = 7 * 24 * 60 * 60 * 1000;

// The OPEN-ENDED vocabulary — a phrase that says "for good", not "just this once". Matched
// by the SAME rule as grants.js's STANDING_PHRASES (a phrase as written, a single word on its own
// boundaries). 'any', "don't wait" and 'without waiting' are deliberately absent: they say "now", not
// "from now on". adds the phrases that say "approved
// for future as well" and their nearest neighbours.
const OPEN_ENDED_PHRASES = Object.freeze([
  'from now on', 'always', 'automatically', 'without asking', 'standing',
  'in the future', 'anytime', 'any time', "don't need to ask", 'dont need to ask',
  'no need to ask', 'until i say', 'until further notice',
  'for future', 'in future', 'going forward', 'from here on', 'every time', 'next time',
]);

/**
 * PURE. The ONE phrase matcher the STANDING_PHRASES and the OPEN_ENDED_PHRASES share: a phrase
 * (one containing a space) is matched as written; a single word is matched on its own boundaries, so
 * "any" cannot fire on "many" or "company". The quote is normalized + lowercased first.
 */
function phraseInText(phrases, quoteNorm) {
  const hay = normalizeQuoteText(quoteNorm).toLowerCase();
  if (!hay) return false;
  return phrases.some((phrase) => (phrase.includes(' ')
    ? hay.includes(phrase)
    : new RegExp(`(?:^|[^a-z0-9])${phrase}(?:[^a-z0-9]|$)`).test(hay)));
}

/**
 * PURE. Does the quote carry an OPEN-ENDED phrase ("from now on", "always"...)? Matched
 * by the SAME rule as grants.js's `standingPhrase` — see `phraseInText`.
 */
function openEndedPhrase(quoteNorm) {
  return phraseInText(OPEN_ENDED_PHRASES, quoteNorm);
}

/** Is this target the standing shape ({remote_url, ref, standing:true}, no sha)? */
function isStandingTarget(target) {
  return Boolean(target && typeof target === 'object' && target.standing === true);
}

/**
 * PURE. Is this a RENEWABLE standing row — one that slides on use instead of running out?
 * Read from the row ALONE (a toGrantRow row, or null): a git_push action ∧ a standing target ∧ an
 * owner attestation (`owner_words` verified as the owner's, or `owner_click` on a card that showed the
 * quote verbatim) ∧ an open-ended phrase ∧ the renewal switch. A ruling is NEVER an input.
 * @param {object|null} row
 * @returns {boolean}
 */
function isRenewableStanding(row) {
  if (!row || typeof row !== 'object') return false;
  if (row.action !== 'git_push' || !isStandingTarget(row.target)) return false;
  const kind = row.attestation && row.attestation.kind;
  if (kind !== 'owner_words' && kind !== 'owner_click') return false;
  return openEndedPhrase(row.quote) && standingRenewalEnabled();
}

/**
 * PURE. The SAME question asked of a row that is still PENDING — it has no
 * attestation yet, so `isRenewableStanding` cannot answer for it. True means "if the owner approves
 * this, it will renew on use": a git_push action ∧ a standing target ∧ an open-ended quote ∧ the
 * renewal switch. The owner's card shows its no-end-date line only for a row this returns true on.
 * @param {object|null} row
 * @returns {boolean}
 */
function renewsOnApproval(row) {
  if (!row || typeof row !== 'object') return false;
  if (row.action !== 'git_push' || !isStandingTarget(row.target)) return false;
  return openEndedPhrase(row.quote) && standingRenewalEnabled();
}

module.exports = {
  STANDING_RENEWAL_FLAG,
  standingRenewalEnabled,
  STANDING_RENEW_IDLE_MS,
  OPEN_ENDED_PHRASES,
  phraseInText,
  openEndedPhrase,
  isStandingTarget,
  isRenewableStanding,
  renewsOnApproval,
};

'use strict';

// The PURE owner-words MATCH — the rule that decides whether a quote is the owner's own words
// and the echo-skew clock it is judged against. Extracted verbatim from lib/program/grants.js (file-size
// extraction; grants.js requires this module and re-exports every name it used to own, so no caller
// changes).
//
// THE RULE. A quote is the owner's own when ALL of the following hold
// (1) a row of the caller's own transcript carries it, OR a programmatic-submission
// ledger entry CTM delivered on behalf of a claimed, passkey-bound owner device
//       (`ownerDevice === true`) carries it                              -> else `quote_not_found`;
//   (2) that row classifies `human` (an owner-device entry is the owner speaking, so it is `human`
//       by construction and satisfies rule (2) too)                      -> else `not_human`;
//   (3) no programmatic-submission ledger entry that could have PRODUCED the row — and is not itself
//       a CTM delivery (`submissionIsCtmDelivery`) — carries it
//                                                                        -> else `programmatic_match`.
// W1: "a ledger entry CTM delivered on behalf of a passkey-bound paired device is the owner typing;
// every other entry is CTM typing." An entry whose `ownerDevice === true` — the ONE value only
// lib/owner-evidence-rows.js#mapSubmissionRows ever computes, from a claimed, passkey-bound, unrevoked
// unexpired `ctm_device_tokens` row OR a fully verified owner signature
// chain — is EXCLUDED from the carrying set entirely, so the owner's own phone reply is never mistaken
// for the EM quoting itself. This module is UNCHANGED by the signed-chain authority rides the
// same one flag the device check already set.
//
// PURE: no store, no clock, no I/O, no `process.env` — only `node:crypto`, for the ledger's own text
// fingerprint. Drivable from a unit test over hand-written evidence rows.

const crypto = require('node:crypto');

// (c'): the SHARED CTM-delivery classifier — the same predicate `classifyUserProvenance` runs
// FIRST. One truth for "the first bytes CTM typed", never a local copy of the `[program …]`/`<session-ask …>`/
// `[CTM] ` literals.
const { matchCtmDeliveryEnvelope } = require('@memda/shared/conversation-provenance');

function text(value) {
  return value === null || value === undefined ? '' : String(value);
}

function str(value) {
  return text(value).trim();
}

// A relay records its submission BEFORE the PTY write, so a programmatic submission that produced a
// transcript row is at most a small skew AFTER it. A carrying submission later than the row by more
// than this is an ECHO of words the row already carried, never their source (a
// program-update notice injected long after a genuine owner submission can make
// `memda_landing_owner_merge` refuse the owner's words with `programmatic_match`).
const ECHO_SKEW_MS = 120000;

/**
 * The ONE text normalization owner-words matching uses: collapse every run of whitespace to a single
 * space and trim. Case-sensitive otherwise — "Push" is not "push", and a grant hangs off the owner's
 * actual words.
 */
function normalizeQuoteText(value) {
  return text(value).replace(/\s+/g, ' ').trim();
}

/** The ledger's own 32-hex text fingerprint (lib/remote-relay-store.js#submissionTextHash). */
function submissionTextHash(value) {
  return crypto.createHash('sha256').update(String(value == null ? '' : value)).digest('hex').slice(0, 32);
}

/**
 * Does one programmatic-submission ledger entry carry the owner's quote? The entry is
 * `{ text }`, `{ textHash }` or `{ preview }`. Conservative on purpose
 * ANY of the three matching refuses the attestation, and an entry that answers none of them simply
 * does not match — the caller fails closed by leaving the grant `pending`.
 */
function submissionCarriesQuote(entry, quoteNorm) {
  if (!entry || typeof entry !== 'object') return false;
  const raw = normalizeQuoteText(entry.text);
  if (raw && raw.includes(quoteNorm)) return true;
  const preview = normalizeQuoteText(entry.preview === undefined ? entry.text_preview : entry.preview);
  if (preview && preview.includes(quoteNorm)) return true;
  const hash = str(entry.textHash === undefined ? entry.text_hash : entry.textHash);
  if (!hash) return false;
  // Only the quote's own fingerprint counts: a row's stored hash IS the hash of its own text, so comparing
  // the two is a tautology that refused every owner quote whenever the ledger held any row.
  return hash === submissionTextHash(quoteNorm);
}

/**
 * The ONE-CHARACTER companion of
 * `submissionCarriesQuote`. For a quote whose whole content is a single character ("A"), the shared
 * SUBSTRING rule makes almost ANY ledger text "carry" it — a program-update notice containing the letter
 * "A" then disqualifies the owner's own one-character row (its `at` is at or before the row, so it
 * "could have produced" it). This is the exact EQUALITY mirror of the transcript-row filter
 * lib/program/owner-questions.js already applies for a one-character quote: the entry carries the quote
 * only when its WHOLE normalized text (or preview) IS the quote. The hash rule is unchanged and still
 * applied here, because it already compares the quote's own fingerprint (exact equality by construction).
 * PURE, same shape and fail-closed contract as `submissionCarriesQuote`.
 * @param {object} entry a ledger entry `{ text }`, `{ preview }` or `{ textHash }`
 * @param {string} quoteNorm the already-normalized quote (`normalizeQuoteText`)
 * @returns {boolean}
 */
function submissionEqualsQuote(entry, quoteNorm) {
  if (!entry || typeof entry !== 'object') return false;
  const raw = normalizeQuoteText(entry.text);
  if (raw && raw === quoteNorm) return true;
  const preview = normalizeQuoteText(entry.preview === undefined ? entry.text_preview : entry.preview);
  if (preview && preview === quoteNorm) return true;
  const hash = str(entry.textHash === undefined ? entry.text_hash : entry.textHash);
  if (!hash) return false;
  return hash === submissionTextHash(quoteNorm);
}

/**
 * One evidence timestamp in ms. W2: a finite NUMBER is already ms (the production reader's own
 * `created_at`), any other value goes through `Date.parse` — so an ISO string from a hand-written
 * fixture and a numeric-column value from the ledger are both read the same way. A missing or
 * unparseable value is NaN, i.e. "no usable time".
 */
function evidenceAtMs(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : NaN;
  return Date.parse(text(value));
}

/**
 * Could this carrying submission have PRODUCED the human row? The ledger records the submission before
 * the PTY write, so a submission that really typed the row sits at or just before it — within
 * ECHO_SKEW_MS after it at most. A submission LATER than the row by more than that is CTM echoing words
 * the row already carried (a program notice quoting the owner, a ruling-revoked line), which must not
 * refuse the owner's own sentence. A missing or unparseable `at` on either side stays conservative: it
 * disqualifies the row, exactly as the pre-echo rule did.
 */
function submissionCouldHaveProducedRow(entry, row) {
  const subAtMs = evidenceAtMs(entry && entry.at);
  const rowAtMs = evidenceAtMs(row && row.at);
  return !Number.isFinite(subAtMs) || !Number.isFinite(rowAtMs) || subAtMs <= rowAtMs + ECHO_SKEW_MS;
}

/**
 * (c') ( (c'), ): a ledger entry cannot
 * have produced a HUMAN row when the entry's own text is a CTM DELIVERY — CTM typed its envelope, so
 * the provider row it produced carries that envelope and classifies `peer`, never `human`. A CTM
 * program notice (`[program <name>] N updates …`) appends the question's `how_to_answer`, so the
 * notice "carried" the quote and, sitting at or before the owner's row, could refuse the owner's
 * genuine words as `programmatic_match`.
 *
 * WHY THE ENVELOPE, NOT CONTAINMENT. (c) asked whether the row CONTAINS the entry's text, which
 * relies on the recorded row being byte-for-byte the typed text: any transformation between the PTY
 * bytes and the JSONL row (trimming, a paste placeholder, truncation) would let a CTM-typed row pass.
 * The envelope is the FIRST bytes CTM types, so a row CTM produced from a delivery always still
 * classifies `peer` — the test is stable under that transformation.
 *
 * The classifier is the SHARED one (`@memda/shared/conversation-provenance#matchCtmDeliveryEnvelope`,
 * the same predicate `classifyUserProvenance` runs FIRST), reading the entry's `text`, or — failing
 * that (no text) — its `preview`, which is a prefix of the same delivery. Keep today's conservative
 * substring rule for everything else: an entry with neither text nor preview (hash-only), and an entry
 * whose text is NOT a CTM delivery (a `web.submit_prompt` composer entry), still disqualify.
 * PURE, no store, no clock, no I/O.
 * @param {object} entry a ledger entry `{ text }`, `{ preview }` or `{ textHash }`
 * @returns {boolean} true when the entry's own text/preview is a CTM delivery envelope
 */
function submissionIsCtmDelivery(entry) {
  if (!entry || typeof entry !== 'object') return false;
  const raw = text(entry.text);
  if (raw) return matchCtmDeliveryEnvelope(raw) !== null;
  const preview = text(entry.preview === undefined ? entry.text_preview : entry.preview);
  if (preview) return matchCtmDeliveryEnvelope(preview) !== null;
  return false; // hash-only (or nothing known): conservative — the previous substring rule stands
}

/**
 * The owner-words MATCH itself, factored out of `attestOwnerWords` so a second caller can accept a
 * quote on exactly the same rule.
 * closes an `owner_questions` row on an owner-typed row of the EM's transcript; it must read the
 * evidence the same way a grant does, so the rule lives here ONCE and both callers share it.
 *
 * PURE, no store, no clock, no I/O. The three conditions are the ones the reasons name, in order:
 *   * no row carries the quote, and no owner-device entry does either -> `quote_not_found`;
 *   * the rows that do are not `human`    -> `not_human` (a program update, an ask, an agent row);
 *   * every human row is also CARRIED by the programmatic-submission ledger — by an entry that is not
 *     itself a CTM delivery — so CTM typed the words itself -> `programmatic_match`.
 * A carrying submission disqualifies a human row only when it could have PRODUCED it (its `at` is no
 * later than the row's own, plus ECHO_SKEW_MS) AND is not a CTM delivery (`submissionIsCtmDelivery`
 * (c')); a later one is an echo of the owner's sentence, and a CTM delivery's own envelope yields a
 * `peer` row, so the FIRST clean human row is returned.
 *
 * W1: "a ledger entry CTM delivered on behalf of a passkey-bound paired device is the owner
 * typing; every other entry is CTM typing." An entry whose `ownerDevice === true` — the ONE value only
 * lib/owner-evidence-rows.js#mapSubmissionRows ever computes, from a claimed, passkey-bound, unrevoked
 * unexpired `ctm_device_tokens` row — is EXCLUDED from `carrying` entirely, so the owner's phone reply is
 * never mistaken for the EM quoting itself. Every other carrying entry still disqualifies.
 *
 * When NO transcript row carries the quote (the store can lag the ledger by minutes), an
 * `ownerDevice === true` entry that carries the quote is a POSITIVE rule-(1) carrier — it returns a
 * synthetic `owner_device` row (`row_ref: submission:<id>`) instead of `quote_not_found`. Conditions
 * (2)/(3) are unaffected: the entry is the owner speaking, never a programmatic producer.
 * @param {object} input
 * @param {Array} [input.transcriptRows] [{text, at, provenance, row_ref}]
 * @param {Array} [input.programmaticSubmissions] [{text|textHash|preview, at, ownerDevice?, id?}]
 * @param {string} input.quoteNorm the already-normalized quote (`normalizeQuoteText`)
 * @returns {{ok:true, reason:'ok', row:object} | {ok:false, reason:string, row:null}}
 */
function matchOwnerWordsRow(input = {}) {
  const quoteNorm = normalizeQuoteText(input.quoteNorm);
  if (!quoteNorm) return { ok: false, reason: 'quote_not_found', row: null };
  const rows = Array.isArray(input.transcriptRows) ? input.transcriptRows : [];
  const submissions = Array.isArray(input.programmaticSubmissions) ? input.programmaticSubmissions : [];
  const matching = rows.filter((row) => row && typeof row === 'object'
    && normalizeQuoteText(row.text).includes(quoteNorm));
  if (!matching.length) {
    // No transcript row carries the quote — the store can lag the ledger by minutes. A
    // ledger entry CTM delivered on behalf of a claimed, passkey-bound, unrevoked, unexpired OWNER
    // DEVICE is the owner typing on their phone (W1), so the entry itself satisfies rules (1) and (2)
    // and the approval attests at submit time. Only `ownerDevice === true` qualifies, and it is NEVER
    // computed in this module (only lib/owner-evidence-rows.js#mapSubmissionRows sets it). Once any
    // transcript row carries the quote, rules (2)/(3) judge it exactly as before.
    const device = submissions.find((entry) => entry && typeof entry === 'object'
      && entry.ownerDevice === true && submissionCarriesQuote(entry, quoteNorm));
    if (!device) return { ok: false, reason: 'quote_not_found', row: null };
    // `at` is an ISO string like a transcript row's, because grants.js reads it with Date.parse
    // (attestOwnerWords' ownerAt); the ledger's own `at` is a number of ms.
    const atMs = evidenceAtMs(device.at);
    return { ok: true, reason: 'ok', row: {
      text: device.text || device.preview || '',
      at: Number.isFinite(atMs) ? new Date(atMs).toISOString() : null,
      provenance: 'owner_device',
      row_ref: device.id ? `submission:${device.id}` : null,
    } };
  }
  const humans = matching.filter((row) => str(row.provenance) === 'human');
  if (!humans.length) return { ok: false, reason: 'not_human', row: null };
  // W1: an owner-device entry is the owner speaking, never CTM — it cannot carry CTM's text.
  const carrying = submissions.filter((entry) => !(entry && entry.ownerDevice === true)
    && submissionCarriesQuote(entry, quoteNorm));
  // (c'): a carrying entry disqualifies a human row only when it could have PRODUCED it (timing
  // the previous rule) AND is NOT itself a CTM delivery — CTM's own typed envelope yields a `peer` row
  // never the owner's `human` row, so a program notice that merely quotes the owner's words cannot
  // stand for it. A non-delivery entry (a composer `web.submit_prompt` row, a hash-only row) keeps the
  // conservative substring rule.
  //
  // The rule stated in lib/program/session-ask-peer.js: "an ask is never approval — the delivered CTM
  // submission is never the owner's words". The exclusion above rests ENTIRELY on the premise that a CTM delivery
  // produced a `peer` row, so it cannot be the row being judged. That premise FAILS for the row
  // itself: when the human row's OWN text is a CTM delivery envelope, the delivery is exactly what was
  // typed at that row — the entry DID produce it. Excluding the entry there
  // let CTM's own delivered text attest as the owner's words whenever the row is, or is stamped
  // `human`. So the exclusion holds only while the row is NOT the delivery; a row that IS a delivery
  // (its own `text` matches the shared classifier, read here with the row's `text` exactly as
  // `matchCtmDeliveryEnvelope` reads an entry's) keeps the conservative substring rule and is refused
  // as `programmatic_match`. Only the "a notice merely QUOTES the owner's words" shape is
  // excluded, and only a NON-delivery row can carry that shape.
  const human = humans.find((row) => !carrying.some((entry) => submissionCouldHaveProducedRow(entry, row)
    && !(submissionIsCtmDelivery(entry) && !submissionIsCtmDelivery(row))));
  if (!human) return { ok: false, reason: 'programmatic_match', row: null };
  return { ok: true, reason: 'ok', row: human };
}

/**
 * One literal as a WHOLE WORD — the SAME boundary rule `restart_primary`'s machine match and
 * `standingPhrase`'s vocabulary apply: "origin" must not fire on "origins" or "originally", and
 * "box" must not fire on "boxer". The literal is escaped, since a git remote name (or a machine
 * base name) is arbitrary text and never a pattern.
 *
 * Moved here verbatim from lib/program/grants.js (
 * the owner-words LEAF is where the machine-naming rule now lives, and grants.js imports this
 * one function and re-exports it, so there is still exactly ONE whole-word boundary rule in the tree.
 */
function wholeWordRe(literal) {
  const escaped = String(literal).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?:^|[^a-z0-9])${escaped}(?:[^a-z0-9]|$)`);
}

/**
 * Does this quote NAME the machine?
 * The rule is the `restart_primary` branch of `quoteNamesTarget` (lib/program/grants.js:396-405)
 * moved here verbatim so the door and the grant door judge the SAME words by the SAME rule
 *
 * * the machine's full (lowercased) id appears in the quote, OR
 *   * the machine's BASE name — the id with a trailing `-<4+ hex>` (CTM's own host suffix) stripped —
 *     appears as a WHOLE word, so "boxer" is never "box".
 *
 * PURE: no store, no clock, no I/O.
 * @param {string} machine the serving machine id (`<base>-<hex>`) the ask names
 * @param {string} quoteNorm the owner's quote (normalized or raw; both are lowercased here)
 * @returns {boolean}
 */
function quoteNamesMachine(machine, quoteNorm) {
  const m = str(machine).toLowerCase();
  if (!m) return false;
  const hay = text(quoteNorm).toLowerCase();
  if (!hay) return false;
  if (hay.includes(m)) return true;
  const base = m.replace(/-[0-9a-f]{4,}$/, '');
  return Boolean(base) && base !== m && wholeWordRe(base).test(hay);
}

module.exports = {
  ECHO_SKEW_MS,
  normalizeQuoteText,
  submissionTextHash,
  submissionCarriesQuote,
  submissionEqualsQuote,
  evidenceAtMs,
  submissionCouldHaveProducedRow,
  submissionIsCtmDelivery,
  matchOwnerWordsRow,
  wholeWordRe,
  quoteNamesMachine,
};

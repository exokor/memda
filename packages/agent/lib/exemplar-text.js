'use strict';

// The one text primitive every owner-voice exemplar read/write goes through.
//
//   cleanExemplarText -- cut forwarded / replied-to material and '>'-quoted lines,
//        then strip, from the END only and repeatedly, the Slack app footer ("Sent using
//        <@U…>") and the parser-appended "Thread: …" / "Files: …" lines. Brain `message_sent` rows are never rewritten; cleaning happens at
//        exemplar read/write time.
//   exemplarQuality -- cheap prose-word floor (MIN_PROSE_WORDS) plus a URL-share
//        ceiling (MAX_URL_SHARE). Applied before any expensive selection work.
//   isSensitiveTopic -- calibration/compensation/promo/PIP/medical talk is never
//        an exemplar, for any venue.
//   jaccardOf -- exact NEAR_DUP_SHINGLE-word-shingle Jaccard for the pack's
//        near-duplicate skip.
//   containsPii / piiKinds -- structured personal data never enters an exemplar or a pair.
//   surfaceFamily / rowFamily / familyTier -- serve a request from its own channel family first.
//
// Purity contract (asserted by tests/exemplar-text.test.js): no I/O, no module loads,
// no environment reads, no clock, no randomness -- same input, same output, on every host.

const MIN_PROSE_WORDS = 20; // A good Slack congratulation note is 25-60 words
const MAX_URL_SHARE = 0.5; // URL characters may not exceed half the text
const NEAR_DUP_JACCARD = 0.8; // Measured ingest copy scores 0.923
const NEAR_DUP_SHINGLE = 4; // words; same tokenizer as accepted-finals' shingleSet

// Slack appends this footer server-side; it cannot be turned off client-side, so every
// consumer must strip it. Anchored at the end, so a mention that appears mid-text is
// left alone.
const SLACK_APP_FOOTER_RE = /\s*_?\*?Sent using\*?_?\s*<@[A-Z0-9]+(?:\|[^>]*)?>\s*$/;

// The legacy `channel_history` Slack ingester (removed in the legacy-ingester cleanup)
// appended "Thread: N repl(y|ies) (latest: …)" and "Files: …" lines to the message body.
// No live writer produces them, so the stored rows are cleaned here.
// Anchored with a leading \n and a trailing $, so it only ever trims the END.
const MCP_SUFFIX_LINE_RE = /\n(?:Thread: \d+ repl(?:y|ies) \(latest: [^\n]*\)|Files: [^\n]*)\s*$/;

// Derived from writing-pack.js FORBID_FACTS: an exemplar's topic is what the drafter
// copies, so sensitive topics are excluded from selection for every venue.
const SENSITIVE_TOPIC_RE = /\b(?:calibrat\w*|compensation|salary|bonus|equity grant|perf(?:ormance)? (?:review|rating)|rating cycle|promo(?:tion)? (?:case|packet|committee|cycle|timing|nomination)|E\d+ promotion|PIP|layoff|laid off|termination|medical|health issue|sick leave)\b/i;

// Quoted material is someone else's words, not the owner's voice (the rule email_reply_parser and
// talon apply to mail bodies). Everything from the first forward / original-message banner or
// "On <date>, <name> wrote:" header on is cut, and '>'-quoted lines (raw or HTML-escaped, as the
// ingesters store them) are dropped. A stored message pair's original can be a short "FYI"
// followed by a whole forwarded email header.
const FORWARD_BANNER_RE = /-{5,}\s*(?:Forwarded message|Original Message)\s*-{5,}/i;
const REPLY_HEADER_RE = /^[ \t]*On\b[^\n]{0,200}\bwrote:[ \t]*$/im;
const QUOTED_LINE_RE = /^[ \t]*(?:>|&gt;)[^\n]*(?:\n|$)/gm;

// Structured personal data (the pattern-recognizer approach of Microsoft Presidio): a contact
// email address, a phone number, a national-id number or a street address. A voice exemplar or
// pair teaches HOW the owner writes; it never needs these, and serving them would copy them into
// drafts, where a served exemplar could carry a home address or a phone number.
const PII_PATTERNS = Object.freeze([
  ['email_address', /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/],
  ['phone_number', /(?<![\d-])(?:\+?\d{1,3}[ .-]?)?\(?\d{3}\)?[ .-]?\d{3}[ .-]\d{4}(?![\d-])/],
  ['national_id', /(?<![\d-])\d{3}-\d{2}-\d{4}(?![\d-])/],
  ['street_address', /\b\d{1,6}\s+(?:[NSEW]{1,2}\.?\s+)?(?:\d{1,4}(?:st|nd|rd|th)|[A-Z][a-z]+)(?:\s+[A-Z][a-z]+){0,3}\s+(?:Ave(?:nue)?|St(?:reet)?|Rd|Road|Blvd|Boulevard|Dr(?:ive)?|Ln|Lane|Way|Ct|Court|Pl(?:ace)?|Pkwy|Parkway|Hwy|Highway)\b/],
]);

// Channel families. Style follows audience: the owner writes differently to colleagues in Slack,
// in email, and to friends and family by text message, so a request is served from its own
// family first. A surface or row with no known family is neutral (null).
const SURFACE_FAMILY_PREFERENCE = Object.freeze({
  slack: Object.freeze(['slack']),
  email: Object.freeze(['email']),
  text: Object.freeze(['text']),
  // A signed document is long-form written work prose: email is its nearest message family.
  document: Object.freeze(['email', 'slack']),
});

// URL tokens: Slack link syntax (<https://…> and <https://…|label>) and bare URLs.
// The Slack form counts in full, label included -- that is the visible token length.
const URL_TOKEN_RE = /<https?:\/\/[^>]*>|https?:\/\/\S+/g;
// Slack mention syntax: <@U123>, <#C123|chan>, <!subteam^S123>.
const MENTION_RE = /<[@#!][^>]*>/g;
// Slack emoji codes (:smile:, :+1:, :shipit:).
const EMOJI_CODE_RE = /:[\w+-]+:/g;
const HAS_LETTER_RE = /\p{L}/u;
const CJK_CHAR_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const CJK_RUN_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+/gu;

/**
 * Cut quoted material (everything from a forward banner or reply header on, and every
 * '>'-quoted line), then remove trailing parser-appended lines and a trailing Slack app
 * footer, from the END only, repeatedly (the footer may precede or follow the suffix
 * lines), then trim. The owner's own unquoted lines are never altered.
 * @param {unknown} text
 * @returns {string}
 */
function cleanExemplarText(text) {
  if (text == null) return '';
  let out = stripQuoted(String(text));
  for (;;) {
    if (SLACK_APP_FOOTER_RE.test(out)) {
      out = out.replace(SLACK_APP_FOOTER_RE, '');
      continue;
    }
    if (MCP_SUFFIX_LINE_RE.test(out)) {
      out = out.replace(MCP_SUFFIX_LINE_RE, '');
      continue;
    }
    break;
  }
  return out.trim();
}

/** Cut at the first forward banner / reply header, then drop '>'-quoted lines. */
function stripQuoted(text) {
  let cut = text.length;
  for (const re of [FORWARD_BANNER_RE, REPLY_HEADER_RE]) {
    const match = re.exec(text);
    if (match && match.index < cut) cut = match.index;
  }
  return text.slice(0, cut).replace(QUOTED_LINE_RE, '');
}

/**
 * The kinds of structured personal data the text carries ([] when none).
 * @param {unknown} text
 * @returns {string[]}
 */
function piiKinds(text) {
  if (text == null) return [];
  const value = String(text);
  if (!value) return [];
  return PII_PATTERNS.filter(([, re]) => re.test(value)).map(([kind]) => kind);
}

/** True when the text carries any structured personal data (see PII_PATTERNS). */
function containsPii(text) {
  return piiKinds(text).length > 0;
}

/**
 * The channel family of a request surface (memda_writing_pack's `surface` vocabulary), or null.
 * @param {unknown} surface
 * @returns {'slack'|'email'|'text'|'document'|null}
 */
function surfaceFamily(surface) {
  const value = String(surface ?? '').trim().toLowerCase();
  if (!value) return null;
  if (value.startsWith('slack')) return 'slack';
  if (value === 'email') return 'email';
  if (value === 'imessage' || value === 'sms' || value === 'text') return 'text';
  if (value === 'doc' || value === 'card_doc') return 'document';
  return null;
}

/**
 * The channel family of a stored owner row (`memories.source` / `memory_type`), or null.
 * @param {{source?: unknown, memory_type?: unknown}} row
 * @returns {'slack'|'email'|'text'|null}
 */
function rowFamily(row) {
  const source = String(row?.source ?? '').trim().toLowerCase();
  const type = String(row?.memory_type ?? '').trim().toLowerCase();
  if (source === 'slack') return 'slack';
  if (type === 'email_sent' || source === 'email' || source === 'gmail') return 'email';
  if (source === 'imessage' || source === 'sms') return 'text';
  return null;
}

// ── the PAIR surfaces ──────────────────────
// A pair is built and read per SURFACE. The surface vocabulary (`chat | email | text | document`) is
// finer than a pair REGISTER (`message | document`): what used to be one mixed `message` register is
// chat, email and text, so a surface is built from its own rows and read back by the same name.
const PAIR_SURFACES = Object.freeze(['chat', 'email', 'text', 'document']);

/**
 * The pair surface a channel family names. `rowFamily`/`surfaceFamily` speak in families; a pair
 * speaks in surfaces, and this is the ONE mapping between them.
 * @param {unknown} family
 * @returns {'chat'|'email'|'text'|'document'|null}
 */
function pairSurfaceOfFamily(family) {
  if (family === 'slack') return 'chat';
  if (family === 'email') return 'email';
  if (family === 'text') return 'text';
  if (family === 'document') return 'document';
  return null;
}

/**
 * The pair surface of a stored OWNER ROW (`memories.source` / `memory_type`), or null. A solo-authored
 * document chunk (`source 'drive'`, `memory_type 'drive_doc_chunk'`) is `document`; every other row
 * goes through its channel family. `rowFamily` itself stays a channel family (serving reads it).
 * @param {{source?: unknown, memory_type?: unknown}|null} row
 * @returns {'chat'|'email'|'text'|'document'|null}
 */
function pairSurfaceOfRow(row) {
  const source = String(row?.source ?? '').trim().toLowerCase();
  const type = String(row?.memory_type ?? '').trim().toLowerCase();
  if (source === 'drive' && type === 'drive_doc_chunk') return 'document';
  return pairSurfaceOfFamily(rowFamily(row));
}

/**
 * The pair REGISTER a pair surface stores under: `document` is its own register, every other pair
 * surface stores under `message` (the register the rows carried before).
 * @param {unknown} surface
 * @returns {'message'|'document'|null}
 */
function registerOfPairSurface(surface) {
  if (!PAIR_SURFACES.includes(surface)) return null;
  return surface === 'document' ? 'document' : 'message';
}

/**
 * The surface of a STORED pair row. In order: `meta.surface` when it is one of `PAIR_SURFACES` (every
 * row this code writes carries one); `'document'` when `meta.register === 'document'`; the
 * source row's own pair surface (`pairSurfaceOfRow`); otherwise null — the source row is gone and
 * nothing recorded the surface.
 * @param {object|null} meta the pair row's parsed metadata
 * @param {{source?: unknown, memory_type?: unknown}|null} sourceRow the row `meta.source_memory_id` names
 * @returns {'chat'|'email'|'text'|'document'|null}
 */
function pairSurfaceOf(meta, sourceRow) {
  const stored = String(meta?.surface ?? '').trim().toLowerCase();
  if (PAIR_SURFACES.includes(stored)) return stored;
  if (String(meta?.register ?? '').trim().toLowerCase() === 'document') return 'document';
  return pairSurfaceOfRow(sourceRow);
}

/**
 * Sort tier of an item's family for a request's family: 0..n-1 for the request's own preferred
 * families in order, n for an item with no known family, n+1 for any other family. A request with
 * no family ranks everything 0, so its order is unchanged.
 * @param {string|null} requestFamily
 * @param {string|null} itemFamily
 * @returns {number}
 */
function familyTier(requestFamily, itemFamily) {
  const preferred = SURFACE_FAMILY_PREFERENCE[requestFamily] || null;
  if (!preferred) return 0;
  const at = itemFamily ? preferred.indexOf(itemFamily) : -1;
  if (at >= 0) return at;
  return itemFamily ? preferred.length + 1 : preferred.length;
}

/** Total characters occupied by URL tokens (Slack links count in full, label included). */
function urlCharCount(text) {
  const matches = text.match(URL_TOKEN_RE);
  if (!matches) return 0;
  let total = 0;
  for (const match of matches) total += match.length;
  return total;
}

/** CJK ideograph runs cost ceil(len / 2) words each; any other letters in the token add 1. */
function cjkWordCount(token) {
  let cjk = 0;
  const rest = token.replace(CJK_RUN_RE, (run) => {
    cjk += Math.ceil([...run].length / 2);
    return ' ';
  });
  return cjk + (HAS_LETTER_RE.test(rest) ? 1 : 0);
}

/**
 * Prose words: whitespace tokens that still carry a letter once Slack links, bare URLs,
 * mentions and :emoji: codes are removed. CJK ideograph runs count as ceil(len / 2).
 */
function proseWordCount(text) {
  const stripped = text
    .replace(URL_TOKEN_RE, ' ')
    .replace(MENTION_RE, ' ')
    .replace(EMOJI_CODE_RE, ' ');
  let count = 0;
  for (const token of stripped.split(/\s+/)) {
    if (!token) continue;
    if (!HAS_LETTER_RE.test(token)) continue;
    count += CJK_CHAR_RE.test(token) ? cjkWordCount(token) : 1;
  }
  return count;
}

/**
 * Quality gate on CLEANED text.
 * @param {string} cleaned
 * @returns {{ok: boolean, prose_words: number, url_share: number, reason: null|'too_short'|'mostly_links'}}
 */
function exemplarQuality(cleaned) {
  const text = cleaned == null ? '' : String(cleaned);
  const url_share = text.length ? urlCharCount(text) / text.length : 0;
  const prose_words = proseWordCount(text);
  let reason = null;
  if (url_share > MAX_URL_SHARE) reason = 'mostly_links';
  else if (prose_words < MIN_PROSE_WORDS) reason = 'too_short';
  return { ok: reason === null, prose_words, url_share, reason };
}

/**
 * Sensitive topics are never exemplars, for any venue.
 * @param {string} cleaned
 * @returns {boolean}
 */
function isSensitiveTopic(cleaned) {
  if (typeof cleaned !== 'string' || !cleaned) return false;
  return SENSITIVE_TOPIC_RE.test(cleaned);
}

/** NEAR_DUP_SHINGLE-word shingle set of lowercased, whitespace-split text. */
function shingleSetOf(text) {
  const words = (text == null ? '' : String(text)).toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return new Set();
  if (words.length < NEAR_DUP_SHINGLE) return new Set([words.join(' ')]);
  const set = new Set();
  for (let i = 0; i + NEAR_DUP_SHINGLE <= words.length; i += 1) {
    set.add(words.slice(i, i + NEAR_DUP_SHINGLE).join(' '));
  }
  return set;
}

/**
 * Exact Jaccard over NEAR_DUP_SHINGLE-word shingles. Texts shorter than
 * NEAR_DUP_SHINGLE words use the whole word list as one shingle; two empty texts -> 0.
 * @param {string} a
 * @param {string} b
 * @returns {number}
 */
function jaccardOf(a, b) {
  const left = shingleSetOf(a);
  const right = shingleSetOf(b);
  if (!left.size && !right.size) return 0;
  let shared = 0;
  for (const shingle of left) if (right.has(shingle)) shared += 1;
  const union = left.size + right.size - shared;
  return union ? shared / union : 0;
}

module.exports = {
  PAIR_SURFACES,
  cleanExemplarText,
  containsPii,
  familyTier,
  pairSurfaceOf,
  pairSurfaceOfFamily,
  pairSurfaceOfRow,
  piiKinds,
  registerOfPairSurface,
  rowFamily,
  surfaceFamily,
  exemplarQuality,
  isSensitiveTopic,
  jaccardOf,
  MIN_PROSE_WORDS,
  MAX_URL_SHARE,
  NEAR_DUP_JACCARD,
  NEAR_DUP_SHINGLE,
  SLACK_APP_FOOTER_RE,
  MCP_SUFFIX_LINE_RE,
  SENSITIVE_TOPIC_RE,
  PII_PATTERNS,
};

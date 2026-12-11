'use strict';

// Owner profile facts: the PERSONAL-ADMIN rule tables and the
// OWNER-PROFILE block an automatic recall renders when the owner's OWN session runs a personal-admin
// turn.
//
// WHY the tables live in lib/ and not in brain/owner-profile.js: this is the ONLY placement that
// keeps the change inside this file set. A `lib/ -> brain/` require is a dependency-lint
// violation (`lint/dependency-rules.json` ladder `shared-memda`; baseline 85, only-down), and
// `brain.js` is exactly at its file-size freeze ceiling (5732 lines) so a new export line there
// would fail `lint:file-size`. The ladder permits the OTHER direction, so `brain/owner-profile.js`
// requires THIS module and re-exports the tables — the public surface
// (`owner-profile.js` exports `PERSONAL_ADMIN_CUES` / `SLOT_WORD_SLOTS` / `selectInjectionSlots`) is
// unchanged, and there is still exactly ONE table.
//
// Rules this module owns:
//   * WHO: `session_role === 'owner'` ONLY, and the role arrives on the recall ARGUMENTS (CTM's own
//     trusted session map — never the hook payload, never the request). Any other or missing role is
//     a hard no (fail closed).
//   * WHEN: surface `automatic` only, the `MEMDA_INJECT_OWNER_PROFILE` kill switch ON (default), and
//     a personal-admin prompt. The PLANNER is deliberately not consulted.
//   * WHAT: only the slots the turn names, read through the handed-in `readProfile` — never the whole
//     profile.
//   * LOGS: no VALUE is ever logged here; the caller records only the knowledge ids it injected.
//
// The profile read defaults to `brain.readOwnerProfile` through the ONE sanctioned lib -> brain seam
// (`lib/brain-events.js`), resolved INSIDE the call and LOADED LAZILY — nothing here is read at
// import, and a caller (or a test) may hand in its own reader instead.

const HEADING = '## Owner profile (personal admin)';
// A conflicting alternative is surfaced, never silently preferred, so the agent asks before using a
// stale value.
const ALT_PREFIX = 'also seen: ';
const MISSING_SUFFIX = ' (no stored value)';

// The personal-admin cue table. A turn may receive the owner-profile block only when
// one of these cues AND at least one PROFILE_SLOT_WORDS entry appear in the same prompt, so the
// feature never fires on an ordinary question that merely mentions a profile word. Word-boundary
// regexes, matched case-insensitively; frozen, and never branched on by slot.
//
// `book` carries a negative lookahead for the compound NOUNS that are not the booking verb ("book
// review", "book club"): a bare `\bbook\b` would fire on a code-review phrase that also names a
// profile word — exactly the false positive a privacy-sensitive injection must not produce.
const PERSONAL_ADMIN_CUES = Object.freeze([
  /\bforms?\b/i,
  /\bfill(?:s|ing|ed)?\s+(?:in|out)\b/i,
  /\bapplications?\b/i,
  /\bappl(?:y|ies|ied)\b/i,
  /\bbooking\b/i,
  /\bbook\b(?!\s+(?:review|club|shop|store|mark|shelf|case|keeper)\b)/i,
  /\breservations?\b/i,
  /\bregister(?:s|ed|ing|ation)?\b/i,
  /\bsign[\s-]?up\b/i,
  /\bcheckout\b/i,
  /\bvisas?\b/i,
  /\brenewals?\b/i,
  /\benroll?(?:s|ed|ing|ment)?\b/i,
]);

// Each slot word names the profile slots it can stand for, read through
// readOwnerProfile({slots}). The keys ARE PROFILE_SLOT_WORDS (owner-profile.test.js pins the two
// together, so this copy can never drift from the vocabulary). The account/member-id words name NO
// enumerable slot — their slot names carry the issuer and are only known once a row is classified —
// so they map to the empty list and a turn naming only those injects nothing (the block builder drops
// an empty slot set rather than reading the whole profile).
const SLOT_WORD_SLOTS = Object.freeze({
  address: Object.freeze(['adr.home', 'adr.work']),
  phone: Object.freeze(['tel.mobile', 'tel.home', 'tel.work']),
  mobile: Object.freeze(['tel.mobile']),
  cell: Object.freeze(['tel.mobile']),
  telephone: Object.freeze(['tel.home', 'tel.work']),
  email: Object.freeze(['email.personal', 'email.work']),
  employer: Object.freeze(['org.employer']),
  spouse: Object.freeze(['related.spouse.name', 'related.spouse.org']),
  wife: Object.freeze(['related.spouse.name', 'related.spouse.org']),
  husband: Object.freeze(['related.spouse.name', 'related.spouse.org']),
  birthday: Object.freeze(['bday']),
  'member id': Object.freeze([]),
  account: Object.freeze([]),
});

// One word-boundary matcher per SLOT_WORD_SLOTS key, built once (the multi-word "member id" becomes
// `\bmember\s+id\b`). Derived from the table, never a second hand-maintained list.
function _slotWordMatcher(word) {
  const escaped = String(word).trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+');
  return new RegExp(`\\b${escaped}\\b`, 'i');
}
const SLOT_WORD_MATCHERS = Object.freeze(
  Object.keys(SLOT_WORD_SLOTS).map((word) => Object.freeze({ word, re: _slotWordMatcher(word) }))
);

/**
 * Does this prompt NAME a personal-admin action AND at least one profile slot?
 * Pure — no db, no clock, no state. `admin` is true only when BOTH a cue and a slot word appear;
 * `slots` is the union of the slots the named words stand for (possibly empty for the
 * account/member-id words, which name no enumerable slot).
 *
 * @param {string} prompt
 * @returns {{admin:boolean, slots:string[]}}
 */
function selectInjectionSlots(prompt) {
  const text = typeof prompt === 'string' ? prompt : '';
  if (!text.trim()) return { admin: false, slots: [] };
  const cue = PERSONAL_ADMIN_CUES.some((re) => re.test(text));
  const slots = [];
  let namedSlotWord = false;
  for (const { word, re } of SLOT_WORD_MATCHERS) {
    if (!re.test(text)) continue;
    namedSlotWord = true;
    for (const slot of SLOT_WORD_SLOTS[word]) if (!slots.includes(slot)) slots.push(slot);
  }
  return { admin: cue && namedSlotWord, slots };
}

// The flag module is required LAZILY and read through the ONE parser (lib/env-flags.js), exactly as
// lib/agent-memory-tools.js reads MEMDA_JOB_AWARE_CONTEXT — the require performs no fs read at import.
let envFlags = null;
function _envFlags() {
  if (envFlags === null) {
    envFlags = require('./env-flags');
    envFlags.registerFlag('MEMDA_INJECT_OWNER_PROFILE', {
      kind: 'bool',
      default: true,
      desc: 'owner-profile facts: on an automatic recall in an OWNER session, inject the owner\'s '
        + 'profile slots a personal-admin prompt names. Default ON; 0 disables the injection entirely.',
    });
  }
  return envFlags;
}
const injectionOn = () => _envFlags().boolFlag('MEMDA_INJECT_OWNER_PROFILE', true);

function _slotLine(slot, found) {
  if (!found) return `- ${slot}${MISSING_SUFFIX}`;
  const alts = Array.isArray(found.alternatives)
    ? found.alternatives.map((alt) => String(alt && alt.value)).filter(Boolean)
    : [];
  const tail = alts.length ? ` (${ALT_PREFIX}${alts.join('; ')})` : '';
  return `- ${slot}: ${String(found.value)}${tail}`;
}

// `brain.readOwnerProfile`, reached through the ONE sanctioned lib -> brain seam (lib/brain-events.js)
// and resolved LAZILY — the require performs no fs read at import, and a caller (or a test) may pass
// its own reader instead.
function _defaultReadProfile(opts) {
  const brain = require('./brain-events').brainProxy;
  return brain.readOwnerProfile(opts);
}

/**
 * The owner-profile
 * facts a prompt NAMES, as per-note verifier CANDIDATES, or `[]` when the turn may not carry them.
 * Replaces `buildOwnerProfileBlock` as the injection entry point: NOTHING here decides to inject.
 * The candidates ride beside the recalled notes into `memory-verifier.js#applyVerifier`, whose model
 * call and k = 1 cap decide — so the keyword test is demoted to the selector of WHICH slots to read
 * (`selectInjectionSlots`) and never the decision to inject.
 *
 * NOTE on the `admin` flag: `selectInjectionSlots` returns `{admin, slots}` where `admin` is
 * `cue && namedSlotWord`. Because the CUE words must no longer decide injection, candidates are built
 * whenever the prompt NAMES a slot word (`slots.length > 0`), REGARDLESS of `admin`. The verifier
 * decides — so a coding prompt that merely mentions "phone" now offers a candidate it can withhold.
 *
 * Returns `[]` when: surface !== 'automatic' | sessionRole !== 'owner' | MEMDA_INJECT_OWNER_PROFILE
 * === '0' | `abstained` (the planner declined) | no profile slot is named | the reader throws.
 * Otherwise ONE candidate per NAMED slot the read actually holds a value for.
 *
 * @param {{surface:string, sessionRole:string, query:string, abstained:boolean,
 *          readProfile?:Function}} opts
 * @returns {Array<{id:string, revision:number, status:string, kind:string, summary:string, why:null,
 *          how_to_apply:null, scope:null, sources:Array, provenance:null, title:string, slot:string,
 *          text:string}>}
 *   `id` = the slot row's `knowledge_id`; `summary`/`text` = the same line `_slotLine` renders, e.g.
 *   "- tel.mobile: <value>" — the shape `context/agent-memory-briefing.js#_block` renders and
 *   `memory-verifier.js#noteTextForVerifier` grades, so the candidate is handled like any recalled note.
 */
function ownerProfileCandidates({ surface, sessionRole, query, abstained, readProfile = _defaultReadProfile } = {}) {
  if (surface !== 'automatic' || sessionRole !== 'owner') return []; // fail closed on every other role
  if (!injectionOn()) return [];
  if (abstained === true) return []; // the planner declined: no text notes, so no profile facts either
  const { slots } = selectInjectionSlots(query);
  // The selector is "the prompt NAMES a profile slot" — the cue words do not gate injection (the
  // verifier does), so `admin` is deliberately not consulted here.
  if (!slots.length) return [];
  if (typeof readProfile !== 'function') return [];
  let profile = null;
  try {
    profile = readProfile({ slots });
  } catch {
    // REPORT: an unreadable profile yields no candidate — the turn continues, and no value or error
    // text is ever logged.
    return [];
  }
  const bySlot = new Map(((profile && profile.slots) || []).map((entry) => [entry.slot, entry]));
  const candidates = [];
  for (const slot of slots) {
    const found = bySlot.get(slot);
    // Only a slot the read actually holds a value for becomes a candidate (a missing slot is never
    // injected, and never a "(no stored value)" line — the verifier only sees facts worth grading).
    if (!found || found.knowledge_id == null || found.value == null || String(found.value).trim() === '') continue;
    // `text` is the same line `_slotLine` renders today ("- tel.mobile: <value>"). `summary` carries
    // the SAME content without the leading list marker: the renderer wraps every note record as
    // "- [<id> r<rev>] <kind>: <summary>", so a leading "- " would double the bullet.
    const text = _slotLine(slot, found);
    candidates.push({
      id: String(found.knowledge_id),
      revision: 1,
      status: 'active',
      kind: 'owner_profile',
      // The ONE renderer reads `summary` (and the verifier reads the same `deliveredNoteText`), so the
      // candidate is shaped exactly like a recalled note and graded on the text the agent receives.
      summary: text.replace(/^-\s*/, ''),
      why: null,
      how_to_apply: null,
      scope: null,
      sources: [],
      provenance: null,
      // `_block` has no dedicated title field; the owner-profile heading rides as the note title so the
      // fact is identifiable, and `kind` is the record's visible label.
      title: HEADING,
      slot,
      text,
    });
  }
  return candidates;
}

module.exports = {
  PERSONAL_ADMIN_CUES,
  SLOT_WORD_SLOTS,
  SLOT_WORD_MATCHERS,
  selectInjectionSlots,
  ownerProfileCandidates,
  OWNER_PROFILE_FLAG: 'MEMDA_INJECT_OWNER_PROFILE',
};

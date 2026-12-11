'use strict';

/*
 * The PURE
 * origin-authority RESOLVER for a feed page.
 *
 * PURE: no database, no filesystem, no application import. The read-pool operation
 * (lib/prompt-origin-read.js) selects the rows; this module decides. That is what makes the authority
 * rules deterministic and directly testable.
 *
 * The ROW-level primitives this resolver is built from —
 * `REVISION_FIELDS`, `computeAuthorityRevision`, `isWellFormedRow`, `unknownEntry`, `provedEntry` — now
 * live in the SHARED pure module `packages/shared/agent-memory-origin-authority.js`, so Memda can apply exactly
 * the same rules to stored authority without importing a CTM lib module. They are re-exported here (with
 * their historical names) so every existing CTM caller is unchanged and there is only ONE copy of the
 * authority logic.
 *
 * THE RULES, in order:
 *   1. Bounds first: more than 500 items, more than 1000 candidate origin rows, or a caller that did
 *      not negotiate origin_schema 1 is unknown for EVERY item. No partial promotion, ever.
 *   2. A stored row is evidence only if its actor/source is a legal PAIR (application/owner_ui is not)
 *      AND its stored authority_revision recomputes from its own fields (shared `isWellFormedRow`).
 *   3. An item is resolvable only with trustworthy evidence: a bounded CTM session id, a 64-hex exact
 *      source revision, and a provider identity the caller proved (its own provider id or a
 *      CTM-PROVED alias — never an arbitrary string a tool passed in).
 *   4. EXACT journal evidence requires the SAME CTM session, the SAME generation, the SAME canonical
 *      body hash, a source-time provider inside the proved identity set, and a stable key that either
 *      is unbound or is the item's own. A different stable key is not a match. A durable source key
 *      already bound at this exact scope to a DIFFERENT revision or a non-owner actor is a conflict
 *      (`source_key_authority_conflict`) — a text correction never re-authors a generated source.
 *   5. Two matching rows are AMBIGUOUS -> unknown.
 *   6. COVERAGE IS BOOKKEEPING, NEVER AUTHORITY. A `covered`
 *      generation still has to be CLEAN — no unbound non-owner write anywhere in it, and no malformed
 *      raw row for it — and an item still has to state the coverage row's own epoch AND cursor; but a
 *      clean, matching coverage row now answers `unknown` / `positive_origin_required`. Only a POSITIVE,
 *      well-formed journal row ever proves authorship, so no caller, tool, coverage epoch or cursor can
 *      obtain a proof-grade owner without one. (A source-bound SCOPE lookup rejects coverage for the
 *      same reason — see lib/agent-memory-source-scope.js.)
 *   7. SOURCE-TIME REPOSITORY: repository fields come from the journal row. An old row without one
 *      answers null; the current checkout is never evidence about historical authorship.
 */

const {
  ORIGIN_SCHEMA_VERSION,
  ORIGIN_LIMITS,
  isSha256Hex,
  isBoundedId,
} = require('@memda/shared/agent-memory-contract');
const {
  REVISION_FIELDS,
  computeAuthorityRevision,
  unknownEntry,
  provedEntry,
  isWellFormedRow,
} = require('@memda/shared/agent-memory-origin-authority');

// The conservative set of generations that a MALFORMED raw row makes untrustworthy, derived from the
// RAW row set (never from the well-formed slice — that filter is exactly what used to hide a corrupt
// pending machine write). A malformed row with a usable session + generation blocks coverage for that
// generation; a malformed row whose session is readable but whose generation is not blocks that whole
// session; and a malformed row with NO readable session blocks the WHOLE PAGE — the page is selected by
// `ctm_session_id IN (...) OR provider_session_id IN (...)`, so such a row can still have entered the
// page through a provider match and can belong to any item in it. Over-blocking is the safe direction:
// coverage is an owner claim, and a corrupt row cannot be proven not to be a pending machine write.
function malformedGenerationIndex(rawRows) {
  const generations = new Set();
  // NOT a live session map: these are the ids of CORRUPT rows whose generation could not be read, used
  // only to block coverage for that session. Named `blockedSessionIds` so no reader (or lint) mistakes
  // this for session-registry access.
  const blockedSessionIds = new Set();
  let wholePage = false;
  for (const row of rawRows) {
    if (isWellFormedRow(row)) continue;
    if (!row || typeof row !== 'object') continue;
    if (!isBoundedId(row.ctm_session_id)) { wholePage = true; continue; }
    if (Number.isSafeInteger(row.process_generation) && row.process_generation >= 0) {
      generations.add(JSON.stringify([row.ctm_session_id, row.process_generation]));
    } else {
      blockedSessionIds.add(row.ctm_session_id);
    }
  }
  return { generations, blockedSessionIds, wholePage };
}

// A durable SOURCE KEY that is already bound to an origin fact cannot be re-authored later. Within the
// item's EXACT scope (same CTM session, same process generation, a provider the caller proved) a bound
// row that is not this item's own exact journal match — a non-owner actor, or the same key at a
// different content revision — is a conflict: a text correction does not re-author a generated source,
// and two bindings on one key must not be resolved by picking the convenient one.
function boundSourceKeyConflicts(item, providerIds, origins) {
  for (const row of origins) {
    // Only a row that is BOUND to this item's durable key, in this item's exact scope, is applicable.
    if (row.matched_stable_key !== item.stable_key) continue;
    if (row.ctm_session_id !== item.ctm_session_id) continue;
    if (row.process_generation !== item.process_generation) continue;
    if (!matchesProvider(row, providerIds)) continue;
    // This row IS the item's own exact journal proof (any actor — a machine write is a valid proof of
    // machine authorship), taken by the journal-match path below. Any OTHER bound row for the same key
    // at the same scope is the conflict.
    if (generationRowMatches(row, item, providerIds)) continue;
    return true;
  }
  return false;
}

// The provider identities an item may be matched under. `proved_provider_aliases` may only be
// populated by CTM's own resolution (a proved join); an unproved tool-supplied alias string is NOT
// read at all, so a caller cannot nominate its own provider identity.
function provedProviderIds(item) {
  const ids = new Set();
  if (isBoundedId(item.provider_session_id)) ids.add(item.provider_session_id);
  if (Array.isArray(item.proved_provider_aliases)) {
    for (const alias of item.proved_provider_aliases) if (isBoundedId(alias)) ids.add(alias);
  }
  return ids;
}

function matchesProvider(row, providerIds) {
  return isBoundedId(row.provider_session_id) && providerIds.has(row.provider_session_id);
}

function stableKeyAgrees(row, item) {
  if (row.matched_stable_key === null || row.matched_stable_key === undefined || row.matched_stable_key === '') return true;
  return row.matched_stable_key === item.stable_key;
}

function generationRowMatches(row, item, providerIds) {
  return row.ctm_session_id === item.ctm_session_id
    && row.process_generation === item.process_generation
    && row.text_sha256 === item.text_sha256
    && matchesProvider(row, providerIds)
    && stableKeyAgrees(row, item);
}

// Stable-key mode is the SCOPE lookup: the item names a durable binding rather than a generation, so
// the ROW supplies the source-time generation and provider. It never falls back to coverage.
function stableKeyRowMatches(row, item, providerIds) {
  return row.matched_stable_key === item.stable_key
    && row.text_sha256 === item.text_sha256
    && row.ctm_session_id === item.ctm_session_id
    && matchesProvider(row, providerIds);
}

// An UNBOUND origin whose actor is not the owner is a pending machine write: `application` and `peer`
// are machine-produced, and `unknown` MUST be treated the same way — an unknown row could be machine
// output, so it can never silently pass as clean coverage (a valid unknown/unknown row hid exactly this
// way). Only a proven `owner` actor is exempt from the pending rule.
function isUnboundNonOwnerWrite(row) {
  const unbound = row.matched_stable_key === null || row.matched_stable_key === undefined
    || row.matched_stable_key === '';
  return unbound && row.actor !== 'owner';
}

function key3(a, b, c) {
  return JSON.stringify([a, b, c]);
}

function resolvePromptOriginAuthorities(input = {}) {
  const items = Array.isArray(input.items) ? input.items : [];
  const rows = Array.isArray(input.origins) ? input.origins : [];
  const coverage = Array.isArray(input.coverage) ? input.coverage : [];
  const limit = Number.isSafeInteger(input.limit) ? input.limit : ORIGIN_LIMITS.maxBatchItems;
  const result = new Map();

  const keys = items
    .map((item) => (item && typeof item === 'object' ? item.stable_key : null))
    .filter((key) => typeof key === 'string' && key);
  const unknownAll = (reason) => {
    for (const key of keys) result.set(key, unknownEntry(reason));
    return result;
  };

  // Rule 1: bounds and feed negotiation come first, and they apply to EVERY item.
  if (input.originSchema !== ORIGIN_SCHEMA_VERSION) return unknownAll('origin_schema_unnegotiated');
  if (items.length > ORIGIN_LIMITS.maxBatchItems || items.length > limit) return unknownAll('overflow');
  if (rows.length > ORIGIN_LIMITS.maxCandidateOrigins) return unknownAll('overflow');
  // A page of coverage rows is bounded too: an over-long page may hide the row that would prove (or
  // disprove) an item, so overflow is unknown for every item rather than a partial promotion.
  if (coverage.length > ORIGIN_LIMITS.maxCandidateOrigins) return unknownAll('overflow');

  const origins = rows.filter(isWellFormedRow);
  const malformed = malformedGenerationIndex(rows);
  const coverageIndex = new Map();
  for (const row of coverage) {
    if (!row || typeof row !== 'object') continue;
    if (row.state !== 'covered' && row.state !== 'unknown') continue;
    coverageIndex.set(key3(row.ctm_session_id, row.provider_session_id, row.process_generation), row);
  }
  // Rule 6's second half: ANY unbound non-owner write in the generation disqualifies coverage, whatever
  // its hash — this is computed from the full bounded generation set, never from a hash-filtered slice.
  // An `unknown` actor counts here: an unknown row could be machine output, so it is never clean.
  const unboundByGeneration = new Map();
  for (const row of origins) {
    if (!isUnboundNonOwnerWrite(row)) continue;
    const generationKey = JSON.stringify([row.ctm_session_id, row.process_generation]);
    unboundByGeneration.set(generationKey, (unboundByGeneration.get(generationKey) || 0) + 1);
  }

  for (const item of items) {
    if (!item || typeof item !== 'object' || !isBoundedId(item.stable_key)) continue;
    // Rule 3: trustworthy evidence, or nothing.
    if (!isBoundedId(item.ctm_session_id) || !isSha256Hex(item.text_sha256)) {
      result.set(item.stable_key, unknownEntry('evidence_missing'));
      continue;
    }
    const providerIds = provedProviderIds(item);
    if (providerIds.size === 0) {
      result.set(item.stable_key, unknownEntry('provider_unproved'));
      continue;
    }
    const generationKnown = Number.isSafeInteger(item.process_generation) && item.process_generation >= 0;

    // Rule 4b (correction item 2): a durable source key already bound at this exact CTM
    // session/generation/provider scope to a different revision or a non-owner actor is a conflict —
    // refused BEFORE the journal match is accepted and long before coverage. A text correction never
    // re-authors a generated source.
    if (generationKnown && boundSourceKeyConflicts(item, providerIds, origins)) {
      result.set(item.stable_key, unknownEntry('source_key_authority_conflict'));
      continue;
    }

    // Rule 4/5: exact journal evidence, or ambiguity.
    const matches = generationKnown
      ? origins.filter((row) => generationRowMatches(row, item, providerIds))
      : origins.filter((row) => stableKeyRowMatches(row, item, providerIds));
    if (matches.length === 1) {
      result.set(item.stable_key, provedEntry(matches[0], 'journal'));
      continue;
    }
    if (matches.length > 1) {
      result.set(item.stable_key, unknownEntry('ambiguous'));
      continue;
    }

    // Rule 6: coverage is BOOKKEEPING, not authority (strengthened D2). The cleanliness and
    // epoch/cursor checks are kept, in this order, so an item in a dirty or mismatched generation still
    // gets its precise reason — but a clean, exactly-matching coverage row now answers
    // `positive_origin_required`: no caller obtains a proof-grade owner without a positive journal row.
    if (!generationKnown) {
      result.set(item.stable_key, unknownEntry('unbound_source'));
      continue;
    }
    const unbound = unboundByGeneration.get(JSON.stringify([item.ctm_session_id, item.process_generation])) || 0;
    if (unbound > 0) {
      result.set(item.stable_key, unknownEntry('pending_machine_write'));
      continue;
    }
    // A malformed raw row for this generation (or an unreadable generation for this session) is just as
    // disqualifying as a well-formed unbound machine write: coverage is only trusted when the WHOLE
    // generation is clean, and a corrupt row cannot be proven to belong elsewhere.
    if (malformed.wholePage
      || malformed.generations.has(JSON.stringify([item.ctm_session_id, item.process_generation]))
      || malformed.blockedSessionIds.has(item.ctm_session_id)) {
      result.set(item.stable_key, unknownEntry('malformed_generation_row'));
      continue;
    }
    let covered = null;
    for (const providerId of providerIds) {
      const row = coverageIndex.get(key3(item.ctm_session_id, providerId, item.process_generation));
      if (row) { covered = row; break; }
    }
    if (!covered || covered.state !== 'covered'
      || !isBoundedId(item.coverage_epoch) || !isBoundedId(item.source_cursor)
      || covered.coverage_epoch !== item.coverage_epoch
      || covered.source_cursor !== item.source_cursor) {
      result.set(item.stable_key, unknownEntry('coverage_unproved'));
      continue;
    }
    result.set(item.stable_key, unknownEntry('positive_origin_required'));
  }
  return result;
}

module.exports = {
  REVISION_FIELDS,
  computeAuthorityRevision,
  resolvePromptOriginAuthorities,
  // Shared by the source-bound scope lookup (lib/agent-memory-source-scope.js), so the "is this row
  // evidence at all?" question has exactly one answer.
  isWellFormedOriginRow: isWellFormedRow,
  authorityEntryForRow: (row) => provedEntry(row, 'journal'),
  unknownAuthorityEntry: (reason) => unknownEntry(reason),
};

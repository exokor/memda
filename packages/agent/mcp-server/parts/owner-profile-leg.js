'use strict';

// The `sources.owner_profile` lookup leg.
//
// It is the sibling of the knowledge leg — a bounded local read with a typed status — but it reads
// the owner's profile SLOTS through brain.readOwnerProfile() instead of generic top-5 BM25, under
// its own 300 ms deadline. It runs when the router matched self_facts, or when the caller forced
// memory, AND the query names one of the profile slot words. Values are returned to the caller;
// the SOURCE status carries slot NAMES and counts only (no value is ever logged).

const S = require('../state');
const { boolFlag } = require('../../lib/env-flags');
// The slot-word vocabulary lives in the pure module; brain.js destructures the SAME frozen array onto
// the brain instance. Reading it here means the gate never throws when `S.brain` is absent or a stub
// (mcp-server -> brain is inside the `memda` ladder layer, which allows `*`).
const { PROFILE_SLOT_WORDS } = require('../../brain/owner-profile');

// The leg's own budget, well inside the 2,000 ms source budget it runs beside.
const OWNER_PROFILE_LEG_TIMEOUT_MS = 300;

// ON unless MEMDA_LOOKUP_OWNER_PROFILE=0 (every flag defaults on in source).
function ownerProfileLegEnabled() {
  return boolFlag('MEMDA_LOOKUP_OWNER_PROFILE', true);
}

function namesSlotWord(query) {
  const text = String(query || '').toLowerCase();
  if (!text) return false;
  // The brain instance carries the same list; a stub/absent brain falls back to the pure module, so
  // this never throws ("no slot word" is the safe answer for a state object with no brain).
  const words = Array.isArray(S.brain?.OWNER_PROFILE_SLOT_WORDS) ? S.brain.OWNER_PROFILE_SLOT_WORDS : PROFILE_SLOT_WORDS;
  return words.some(word => text.includes(String(word)));
}

// Run when the route is self_facts, or the caller forced memory, and the query names a slot
// word. The route match alone is not enough — a forced memory call about a coding bug must not pay
// for a profile read.
function shouldSearchOwnerProfile({ route, forceMemory = false, query } = {}) {
  if (!ownerProfileLegEnabled()) return false;
  const matchedSelfFacts = Boolean(route?.matched?.some(match => match.name === 'self_facts'));
  if (!matchedSelfFacts && !forceMemory) return false;
  return namesSlotWord(query);
}

function summarizeSlots(profile) {
  return (profile?.slots || []).map(slot => slot.slot);
}

/**
 * Run the leg under `withDeadline` (the caller's withMcpDeadline). Returns
 * `{ slots, missing, source }` — `source` is the typed `sources.owner_profile` status.
 */
async function searchOwnerProfileLeg({ query, withDeadline }) {
  const read = await withDeadline(
    () => S.brain.readOwnerProfile(),
    OWNER_PROFILE_LEG_TIMEOUT_MS,
    ({ duration_ms, timeout_ms }) => ({
      ok: false,
      reason: 'owner_profile_timeout',
      error: `Owner profile read exceeded ${timeout_ms}ms`,
      timed_out: true,
      duration_ms,
      timeout_ms,
      slots: [],
      missing: [],
      scanned: 0,
    })
  );
  const slots = read?.slots || [];
  const source = {
    searched: true,
    ok: !read?.timed_out,
    reason: read?.reason || '',
    error: read?.error || '',
    timed_out: Boolean(read?.timed_out),
    duration_ms: read?.duration_ms,
    timeout_ms: read?.timeout_ms ?? OWNER_PROFILE_LEG_TIMEOUT_MS,
    count: slots.length,
    slots: slots.map(slot => slot.slot), // names only — never values
    missing: read?.missing || [],
    query_named_slot_word: true,
  };
  return { slots, missing: read?.missing || [], source };
}

/**
 * The `memda_lookup_context` tool-result fragment for this leg: `{ owner_profile, source }`, or null
 * when the leg must not run. Extracted WHOLE: lookupMemdaContext in 04-evidence-from.js is at
 * its function-size budget, so its call site stays a one-liner. A failed read is a TYPED source
 * status, never a thrown tool error.
 */
async function resolveOwnerProfileLeg({ route, forceMemory = false, query, withDeadline } = {}) {
  // The gate is a pure predicate, but it reads the route and the state seam; a throw here (a stubbed
  // or partial `S`) must never break the whole lookup. "The leg does not run" is the safe answer.
  let shouldRun = false;
  try {
    shouldRun = shouldSearchOwnerProfile({ route, forceMemory, query });
  } catch (err) {
    console.warn('[mcp] owner profile gate failed:', err.message);
    return null;
  }
  if (!shouldRun) return null;
  try {
    const leg = await searchOwnerProfileLeg({ query, withDeadline });
    return { owner_profile: { slots: leg.slots, missing: leg.missing }, source: leg.source };
  } catch (err) {
    console.warn('[mcp] owner profile leg failed:', err.message);
    return {
      owner_profile: { slots: [], missing: [] },
      source: { searched: true, ok: false, reason: 'owner_profile_failed', count: 0, error: err.message },
    };
  }
}

exports.OWNER_PROFILE_LEG_TIMEOUT_MS = OWNER_PROFILE_LEG_TIMEOUT_MS;
exports.ownerProfileLegEnabled = ownerProfileLegEnabled;
exports.namesSlotWord = namesSlotWord;
exports.shouldSearchOwnerProfile = shouldSearchOwnerProfile;
exports.searchOwnerProfileLeg = searchOwnerProfileLeg;
exports.resolveOwnerProfileLeg = resolveOwnerProfileLeg;

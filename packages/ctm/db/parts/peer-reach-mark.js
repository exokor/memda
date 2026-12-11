/**
 * The reach mark's ONE spelling, and its only normalizer.
 *
 * While the
 * outbound-only fact is in force a member advertises `reach = 'link-only'`, and the mark rides the
 * member's existing `machines.peer_json` block — so the row that must not be dialled still says so
 * after it is stored and read back.
 *
 * This file is deliberately a leaf: no requires at all, and the token repeated rather than read from
 * lib/member-dial-candidates.js, because it sits inside db.js's ratcheted forward closure
 * (tools/test-reach-lint.js `dbForwardClosure`), exactly like the memberKey/relayOrigins rules of
 * db/parts/14-record-sync.js and db/parts/08-migrate-to-2.js beside it. The dial lists' own spelling
 * (lib/member-dial-candidates.js `LINK_ONLY_REACH`) and this one are pinned against each other by
 * tests, so a stored mark and a dialled mark cannot drift apart.
 *
 * Callers hand the mark in whichever spelling they hold it: a roster record carries it BESIDE the peer
 * block (`member.reach` — db/parts/14-record-sync.js `replaceRosterMachines`), while a stored or
 * manifest block holds it INSIDE it (`peer.reach` — `_storedPeer`, `_machinePeer`). Both spellings and
 * an absent mark go through `normalizeReach`.
 */
const REACH_LINK_ONLY = 'link-only';

/** The mark as a row may keep it — the ONE value this build implements, or '' for anything else. */
function normalizeReach(value) {
  return typeof value === 'string' && value.trim() === REACH_LINK_ONLY ? REACH_LINK_ONLY : '';
}

exports.REACH_LINK_ONLY = REACH_LINK_ONLY;
exports.normalizeReach = normalizeReach;

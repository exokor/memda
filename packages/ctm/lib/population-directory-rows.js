'use strict';

// The ROW half of the
// demand-only fleet directory — the bounded WIRE gates and the closed row projection the directory
// page, the member lookup and the join all share. These helpers were moved verbatim out of
// `lib/population-directory.js` when that module's own brief pushed it past its 1500-line cap; the
// rule they encode did not change, only the file they live in. `population-directory.js` requires
// this module and re-exports the same names, so `module.exports` there is unchanged.
//
// WHAT LIVES HERE. Nothing stateful and nothing injected: every function is a pure shape gate over a
// value a caller already holds. The directory's dependency seam (`configure`/`_deps`), its transport
// ladder and its role logic all stay in `population-directory.js`.

const crypto = require('node:crypto');

const { MAX_ID_LENGTH } = require('./population-contract');
// The member's own peer block and revision ride the same closed wire projection as its urls — the
// SAME normalizers the self record mints them with, so a record this machine publishes is admitted
// byte-for-byte elsewhere. Leaf module (node:crypto only), so this edge adds no cycle.
const { normalizePeerBlock, normalizeRecordRev } = require('./population-self-record');
// The ONE dial ordering (`bearerDialCandidates`) — a LEAF, so this edge is safe.
// The same edge carries the ONE reach-mark spelling, so a row admitted here and a row
// dialled elsewhere can never disagree about the mark.
const { bearerDialCandidates, normalizeReachMark } = require('./member-dial-candidates');

// The announcement and directory-member wire bounds.
const MAX_MEMBER_URLS = 3;
const MAX_URL_LENGTH = 1000;
const MAX_DISPLAY_NAME_LENGTH = 200;

// Non-empty, at most MAX_ID_LENGTH, no whitespace at all — the same strict id shape
// lib/population-contract.js pins for an assignment, applied to the ORIGINAL wire value.
const STRICT_ID_RE = /^\S{1,160}$/;

function isStrictId(value) {
  return typeof value === 'string' && value.length <= MAX_ID_LENGTH && STRICT_ID_RE.test(value);
}

/**
 * The bounded URL list a member may carry — at most MAX_MEMBER_URLS entries, each a
 * non-empty string of at most MAX_URL_LENGTH characters, trimmed of a trailing slash. Anything else
 * (a non-array, a non-string, an over-long entry) is DROPPED rather than truncated into a different
 * address: a truncated URL is a different machine.
 */
function normalizeMemberUrls(value) {
  if (!Array.isArray(value)) return [];
  const out = [];
  for (const entry of value) {
    if (out.length >= MAX_MEMBER_URLS) break;
    if (typeof entry !== 'string') continue;
    const url = entry.trim().replace(/\/+$/, '');
    if (!url || url.length > MAX_URL_LENGTH) continue;
    if (!out.includes(url)) out.push(url);
  }
  return out;
}

// The pin a MEMBER may
// publish for its own LAN leaf. The canonical rule is the store's (`db/parts/14-record-sync.js`
// `_normalizeLanTls`): a lowercase 64-hex SHA-256 DER digest, https urls only, bounded. It is
// mirrored HERE because this is the WIRE-shape gate — a malformed block must be dropped before it is
// encoded, not only when a receiver persists it.
const LAN_TLS_FINGERPRINT_RE = /^[0-9a-f]{64}$/;
const MAX_LAN_TLS_URLS = 8;

/**
 * The member pin block, normalized — or `null` when there is nothing usable. `null` (never `{}`) is
 * the "no pin" answer, so a member that carries none is encoded WITHOUT the key: "no pin here" can
 * never be read by a receiver as "erase the pin you hold" (`upsertMachineRow`'s CASE guard).
 *
 * A valid `spki` (the leaf's 64-hex SPKI hash) rides beside the fingerprint; a malformed
 * one is DROPPED, leaving the legacy `{ fingerprint, urls }` block unchanged.
 */
function normalizeLanTlsBlock(value) {
  const source = value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  if (!source) return null;
  const fingerprint = String(source.fingerprint || '').trim();
  if (!LAN_TLS_FINGERPRINT_RE.test(fingerprint)) return null;
  const urls = [];
  for (const raw of Array.isArray(source.urls) ? source.urls : []) {
    const url = String(raw || '').trim();
    if (!/^https:\/\//i.test(url)) continue;                    // an http (plaintext) url advertises nothing
    let parsed = null;
    try { parsed = new URL(url); } catch { parsed = null; }     // expected: a non-URL advertises nothing
    if (!parsed || parsed.protocol !== 'https:') continue;
    if (!urls.includes(url)) urls.push(url);
    if (urls.length >= MAX_LAN_TLS_URLS) break;
  }
  if (!urls.length) return null;
  const spki = String(source.spki || '').trim().toLowerCase();
  return LAN_TLS_FINGERPRINT_RE.test(spki) ? { fingerprint, spki, urls } : { fingerprint, urls };
}

/**
 * The peer block's WIRE gate. It is `normalizePeerBlock` (the self record's
 * own normalizer, `lib/population-self-record.js`) PLUS the crypto fact the store enforces — a
 * `memberKey` must be base64 of an Ed25519 SPKI DER (`db/parts/14-record-sync.js`
 * `_normalizeMemberKey`). Mirroring it HERE is the same rule `normalizeLanTlsBlock` follows: this is
 * the wire-shape gate, so a malformed memberKey is dropped BEFORE it is encoded, never carried as far
 * as a receiver that would then have to drop it — "a malformed memberKey is dropped, never stored".
 * `null` (never `{}`) is the "no peer block" answer, so a member with no usable key is encoded WITHOUT
 * the key (a receiver's CASE guard keeps the block it holds).
 */
function normalizePeerPinBlock(value) {
  const block = normalizePeerBlock(value);
  if (!block) return null;
  return _isEd25519MemberKey(block.memberKey) ? block : null;
}

/** Is `value` base64 of an Ed25519 SPKI DER? The store's own check (`_normalizeMemberKey`). */
function _isEd25519MemberKey(value) {
  const memberKey = String(value || '').trim();
  if (!memberKey) return false;
  try {
    return crypto.createPublicKey({ key: Buffer.from(memberKey, 'base64'), format: 'der', type: 'spki' })
      .asymmetricKeyType === 'ed25519';
  } catch {
    return false; // expected: an unparseable key is not a key — the block is dropped, never half-carried
  }
}

/**
 * The legacy fingerprint+urls view of a normalized pin block — the earlier comparison (`spki` is
 * ignored), so `applyMemberUpsert` compares exactly what it always did until BOTH sides know the key.
 */
function _pinComparable(block) {
  return block ? JSON.stringify({ fingerprint: block.fingerprint, urls: block.urls }) : 'null';
}

/**
 * The closed member projection — exactly three fields, none of them owner/role/trust.
 *
 * A FOURTH, OPTIONAL field rides the same closure — `lanTls`, the pin this
 * member published for its own LAN leaf. It is admitted only when `normalizeLanTlsBlock` accepts it
 * and OMITTED otherwise, so a member with no pin is still encoded as the exact three-field row it
 * always was (and the announcement's constant encoded size is unchanged for such rows).
 *
 * Two more OPTIONAL fields ride the same closure, under the same "omit when
 * absent/invalid" rule — `peer` (`{memberKey: string <= 200, relayOrigins: https origins <= 8}`,
 * plus the `relayForbidden: true` self-report and the `relayVerified` stamp, all
 * optional; anything else dropped) and `rev` (a safe integer >= 1; anything else dropped). Both are
 * read by the receiver's rev merge rule (`applyMemberUpsert`), and every caller that passes neither —
 * the legacy announce, the two hub-bridge demand paths — reads exactly the member it read before.
 *
 * One more OPTIONAL field
 * rides the closure — `reach`, the outbound-only member's own mark, admitted ONLY in the one value this
 * build implements (`'link-only'`; anything else is dropped, never echoed). Without it a link-only
 * member's roster record and directory page would lose the mark in transit, and a peer reading the page
 * back would dial the stale pins the mark exists to suppress. A member with no mark is encoded as the
 * exact row it always was.
 */
function normalizeMember(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const instanceId = value.instanceId;
  if (!isStrictId(instanceId)) return null;
  const urls = normalizeMemberUrls(value.urls);
  if (!urls.length) return null;
  const displayName = typeof value.displayName === 'string'
    ? value.displayName.slice(0, MAX_DISPLAY_NAME_LENGTH)
    : '';
  const member = { instanceId, urls, displayName };
  const lanTls = normalizeLanTlsBlock(value.lanTls);
  if (lanTls) member.lanTls = lanTls;
  const peer = normalizePeerPinBlock(value.peer);
  if (peer) member.peer = peer;
  const rev = normalizeRecordRev(value.rev);
  if (rev) member.rev = rev;
  const reach = normalizeReachMark(value.reach);
  if (reach) member.reach = reach;
  return member;
}

/**
 * A row's DIAL order — the ONE order `bearerDialCandidates` gives,
 * replacing this module's own urls-then-url copy. The relay ingress is never offered.
 *
 * The WIRE projections are NOT this list: `announcedUrlsOf` (below) is what an announcement or a
 * discovery page carries. The candidate order is origin-deduped (dialling the same origin twice is
 * pointless) and LAN-first, so using it for a projection would silently DROP a second path on the same
 * origin and re-order the row's published urls — a wire change, not a dial change.
 */
function _dialUrlsFor(row) {
  return bearerDialCandidates(row).map((candidate) => candidate.url);
}

/**
 * A row's ANNOUNCED urls — the roster `urls`, else the single pinned `url`, bounded by
 * the same member limits an announcement carries. This is the earlier body of `_dialUrlsFor`, kept
 * because ONE caller does NOT dial: `applyMemberUpsert` asks "did this announcement change anything?"
 * by comparing the stored row's urls with the announced ones, and an announcement carries the row's
 * urls — never the DIAL candidate list (which prepends the pinned LAN leaf and re-orders). Comparing
 * against the candidate list would make every re-announcement look material and re-bump the roster.
 */
function announcedUrlsOf(row) {
  const list = normalizeMemberUrls(row && row.urls);
  if (list.length) return list;
  const pinned = String((row && row.url) || '').trim().replace(/\/+$/, '');
  return pinned ? [pinned] : [];
}

/**
 * The owner-cached STABLE block a directory row may carry, included ONLY when the row already
 * carries it. Nothing here probes, and an unknown value is omitted rather than invented.
 *
 * `health` and `lastSeenAt` are deliberately NOT projected. They move WITHOUT a roster-revision
 * bump, so a page carrying them is served from a tag that cannot see the change: the client would be
 * told `304` about a row whose only visible difference is a freshness field it asked for. The
 * directory is DISCOVERY metadata (id, display name, dial URLs, the stable `memdaUrl`); freshness is a
 * separate demand call, never a rides-along field here.
 */
function _cachedFacts(row) {
  const out = {};
  // A cached dial URL is admitted only inside the module's own URL bound. An over-long one is
  // DROPPED, never truncated into a different address (the same rule `normalizeMemberUrls` applies).
  const memdaUrl = String((row && row.memdaUrl) || '').trim();
  if (memdaUrl && memdaUrl.length <= MAX_URL_LENGTH) out.memdaUrl = memdaUrl;
  return out;
}

/**
 * The bounded row projection — the three named fields plus whatever was already cached. Every
 * field is bounded BY MEMBER LIMITS here, which is what makes a single projected row (and therefore a
 * one-row page) fit the 48 KiB page budget by construction; a value outside its bound is dropped or
 * sliced, never returned unbounded.
 *
 * The row's `rev` rides the page when the owner holds one, so a
 * member reading the directory back can SEE that the primary's copy of its own record is missing or
 * older and re-announce. It is the SAME safe-integer >= 1 shape `normalizeMember`/the record
 * use, and it is OMITTED for a row with none (a legacy peer, or a row no announcement has staged), so
 * every page that carried no revision is encoded exactly as it was before.
 */
function projectRow(row) {
  const rev = normalizeRecordRev(row && row.recordRev);
  // The coordinates identity and reach travel with — the pin (`lanTls`, with
  // `spki`) and the `peer` block (memberKey + relay origins). Both go through the SAME wire gates the
  // announce path uses (`normalizeLanTlsBlock` / `normalizePeerPinBlock`), so a malformed spki or
  // memberKey is dropped HERE, never carried on the page, and a row with none is encoded exactly as it
  // was before (the key is omitted, never `{}` — a receiver's CASE guard keeps the block it holds).
  const lanTls = normalizeLanTlsBlock(row && row.lanTls);
  const peer = normalizePeerPinBlock(row && row.peer);
  // The reach mark travels with the row too — it is a fact ABOUT the
  // row's addresses, so a page that dropped it would hand a reader a member it may not dial. Both
  // spellings a stored row can carry are read (the row's own `reach`, or the raw `peer` block's — the
  // store writes the mark into `peer_json`, and `normalizePeerPinBlock` above keeps only the identity
  // keys, so the peer spelling must be read from the RAW row), through the ONE gate, and a row with no
  // mark is encoded exactly as before.
  const reach = normalizeReachMark((row && row.reach) || (row && row.peer && row.peer.reach));
  return {
    instanceId: String((row && row.instanceId) || ''),
    displayName: String((row && row.displayName) || '').slice(0, MAX_DISPLAY_NAME_LENGTH),
    // The page carries the row's ANNOUNCED urls (bounded), never the dial candidate list — the
    // candidate order is origin-deduped and LAN-first, so publishing it would drop a second path on the
    // same origin and re-order the row's urls. The DIAL sites read `_dialUrlsFor`.
    urls: normalizeMemberUrls(announcedUrlsOf(row)),
    ...(rev ? { rev } : {}),
    ...(lanTls ? { lanTls } : {}),
    ...(peer ? { peer } : {}),
    ...(reach ? { reach } : {}),
    ..._cachedFacts(row),
  };
}

/**
 * A lookup answer is admitted only when the row names EXACTLY the requested id —
 * compared on the RAW value, so a numeric id or a re-cased one is a DIFFERENT identity rather than
 * the same machine — and only when it survives the closed member projection (bounded URL list, no
 * extra fields). A wrong id or a malformed row is `directory_response_invalid`; it is never adopted,
 * cached or re-queried.
 */
function attestedMember(row, requestedId) {
  if (!row || typeof row !== 'object' || Array.isArray(row)) return null;
  if (row.instanceId !== requestedId) return null;
  // The lookup answer carries the SAME closed projection the page does — the
  // pin (with `spki`) and the `peer` block — normalized through the shared gates, so a lookup and a
  // page can never disagree about a member's identity/reach facts. The reach mark rides
  // the same closure, read from either spelling the answered row carries.
  return normalizeMember({
    instanceId: row.instanceId,
    urls: row.urls,
    displayName: row.displayName,
    lanTls: row.lanTls,
    peer: row.peer,
    reach: row.reach || (row.peer && row.peer.reach),
  });
}

module.exports = {
  MAX_MEMBER_URLS,
  MAX_URL_LENGTH,
  MAX_DISPLAY_NAME_LENGTH,
  STRICT_ID_RE,
  LAN_TLS_FINGERPRINT_RE,
  MAX_LAN_TLS_URLS,
  isStrictId,
  normalizeMemberUrls,
  normalizeLanTlsBlock,
  normalizePeerPinBlock,
  _pinComparable,
  normalizeMember,
  _dialUrlsFor,
  announcedUrlsOf,
  _cachedFacts,
  projectRow,
  attestedMember,
};

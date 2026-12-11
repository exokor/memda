'use strict';

// The DEMAND-ONLY fleet directory and the BOUNDED pairing/announcement that keeps
// background population linear in N.
//
// WHAT THIS MODULE REPLACES. `POST /api/machines/pair` used to answer a successful join by pushing
// the WHOLE roster to EVERY other member (N recipients x O(N) body). Receiver-side filtering is too
// late: the bytes and the fan-out have already happened. This module owns the two bounded send sites
// instead —
//
//   * `buildJoinMembers`   — the join's `members` is at most MAX_JOIN_MEMBERS (4) rows: this machine,
//                            the machine being joined, and at most the two owner-pinned roots that
//                            are verified registered pool members here.
//   * `announceMembership` — after a local join, ONE fixed-size announcement naming ONE member
//                            (`{ v, targetInstanceId, assignmentDigest, member }`, JSON <= 8 KiB) to
//                            the pinned primary, and a primary relays the same ONE row to its standby.
//
// WHAT THIS MODULE IS NOT. No election, no per-device crypto, no role assignment, no configuration
// import: the shared pool secret plus the authenticated asserted peer id is the EXISTING trust
// boundary, and the owner-pinned assignment is a configuration label, never a certificate.
// Nothing here starts a timer, downloads a roster, re-exports a received directory, or writes an
// assignment.
//
// BOUNDS ARE THE CONTRACT. Every send is a FIXED path (`DIRECTORY_PATH` / `DIRECTORY_MEMBER_PATH`),
// a bounded body, a bounded response and a whole-request deadline. `redirect: 'error'` — a 3xx is a
// refusal, never a hop to a URL the caller did not pin.

// The page tag folds in THIS machine's own directory entry, so the fingerprint needs a hash. The
// builtin is used (no dependency, no per-device crypto, no key material) and only over bounded local
// state — see `_selfEntryFingerprint`.
const crypto = require('node:crypto');

const {
  MAX_POPULATION_COORDINATORS,
  MAX_ID_LENGTH,
  storedAssignmentDigest,
} = require('./population-contract');
// `baseUrl` is a machine ROW url (`http://<name>.localhost:<port>` for an SSH-forwarded row),
// which listens on this host's 127.0.0.1 but does not resolve on macOS (measured ENOTFOUND). Same
// rewrite as the three other choke points; a pure leaf, so this edge adds no cycle.
const { loopbackDialUrl } = require('./loopback-dial');
const { machineUrlIsPhoneIngress, MACHINE_URL_PHONE_INGRESS } = require('./canonical-origin');
// The member's own
// peer block and revision ride the same closed wire projection as its urls — the SAME normalizers the
// self record mints them with, so a record this machine publishes is admitted byte-for-byte elsewhere.
// Leaf module (node:crypto only), so this edge adds no cycle.
const { normalizeRecordRev } = require('./population-self-record');
// The row half — the bounded WIRE gates and the closed row projection — moved to
// its own leaf when this module's brief pushed it past the 1500-line cap. The names below are
// re-exported unchanged, so every caller of this module reads exactly what it read before.
const {
  MAX_MEMBER_URLS,
  MAX_URL_LENGTH,
  MAX_DISPLAY_NAME_LENGTH,
  isStrictId,
  normalizeMemberUrls,
  normalizeLanTlsBlock,
  normalizePeerPinBlock,
  normalizeMember,
  _dialUrlsFor,
  announcedUrlsOf,
  projectRow,
  attestedMember,
} = require('./population-directory-rows');
// The `encKey` pair VERIFIER — the SAME rule the store applies (`_verifyEncBinding`).
const { verifyEncKey } = require('./pool-credential-crypto');
// The hub-bridge POPULATION lane — the box-side link helpers the transport ladder
// below climbs (`isLinkedHub` / `callLinkedHub` / `callRelayed` / `linkCallAccepted`). It is a LEAF
// (it requires nothing), so this edge adds no cycle and the box half can be read here in full.
const populationLink = require('./hub-bridge-population-ops');

// The shared narrow transport's fixed paths. A caller can never name a method, a path or a
// host from a request body; the only variable part is the pinned root's registered base URL.
const DIRECTORY_PATH = '/api/pool/directory';
const DIRECTORY_MEMBER_PATH = '/api/pool/directory/member';
const poke = require('./population-directory-poke').createPokeSender({ deps: () => _deps, currentConfiguration, selfInstanceId, roleFor, listRows, isPoolMember, isStrictId, pinnedRootBase, requestJson }); // The rowless poke — its constants, coalescing ledger, root gate and whole fan-out live in lib/population-directory-poke.js, which requires this file NOTHING (the core hands it these read-only seams), so the split adds one edge and no cycle; its surface is re-exported at the bottom.

// The join's protocol marker. A source that sends it promises the bounded shape below; a box
// that sees it validates before spending the code.
const POPULATION_PROTOCOL = 1;

// Self + the joined machine + at most the two pinned roots.
const MAX_JOIN_MEMBERS = 1 + 1 + MAX_POPULATION_COORDINATORS;
// With no owner-pinned assignment there is no root to name — self + the joined machine, only.
const MAX_JOIN_MEMBERS_UNCONFIGURED = 2;

// The announcement wire bounds. (`MAX_MEMBER_URLS`/`MAX_URL_LENGTH`/
// `MAX_DISPLAY_NAME_LENGTH` are the row module's — required above and re-exported unchanged.)
const MEMBER_BODY_LIMIT_BYTES = 8192;
const DIRECTORY_RESPONSE_LIMIT_BYTES = 64 * 1024;
const ANNOUNCEMENT_DEADLINE_MS = 15000;
// The TRANSPORT-CLASS refusals of the DIRECT directory dial — the ones that
// prove nothing reached the target's directory, so the SAME bounded body may still be carried one hop
// through the linked hub. A TYPED answer from the target (any other `directory_*` code: a 3xx refusal,
// a malformed or over-large response, a role/source/assignment refusal) is deliberately NOT here — the
// target ran and answered, and a second delivery would be a second write.
const RELAY_FALLBACK_CODES = Object.freeze([
  'directory_unavailable',
  'directory_transport_failed',
]);
// A page walk is bounded by the CURSOR the target itself returns (it terminates the walk) and,
// defensively, by this page count — 64 pages x the 50-row page maximum is far above any realistic
// fleet, and a truncated walk is reported as such, never silently
// presented as the whole directory.
const DIRECTORY_READ_MAX_PAGES = 64;

// The paged read's bounds.
const DIRECTORY_PAGE_DEFAULT = 25;
const DIRECTORY_PAGE_MAX = 50;
// The ROW budget a page is measured against, deliberately below the 64 KiB response cap so
// the envelope (ok/members/nextCursor/revision/etag/proxiedFrom) can never push a valid page over it.
const DIRECTORY_PAGE_BYTE_LIMIT = 48 * 1024;
// The incoming `If-None-Match` this machine is willing to FORWARD to the pinned primary — a
// non-empty string inside this bound, verbatim, and nothing else. A caller can never make this machine
// emit an unbounded header, and a tag this machine invented locally is never forwarded.
const MAX_IF_NONE_MATCH_LENGTH = 500;
// An ETag read off an UPSTREAM response is echoed only when it is a bounded, control-free ASCII
// token — never arbitrary upstream bytes (no header splitting, no unbounded echo).
const MAX_ETAG_LENGTH = 200;

// The closed business-code -> HTTP status map for this family. A refusal is always one of these
// names; a raw stack, a secret or an upstream body never reaches a caller.
const BUSINESS_STATUS = Object.freeze({
  directory_query_invalid: 400,
  directory_member_invalid: 400,
  machine_url_is_phone_ingress: 400,
  directory_protocol_invalid: 400,
  directory_peer_required: 403,
  directory_secret_stale: 403,
  directory_source_unknown: 403,
  directory_source_not_primary: 403,
  // A RELAY-delivered announcement named a row that is not the sending
  // machine's own. The relay knows which box it speaks for, so this is a named refusal, not a write.
  directory_source_not_member: 403,
  directory_role_unavailable: 409,
  directory_target_mismatch: 409,
  directory_assignment_mismatch: 409,
  directory_owner_action_required: 409,
  population_setup_required: 409,
  directory_request_too_large: 413,
  directory_unavailable: 503,
  directory_transport_failed: 502,
  directory_redirect_refused: 502,
  directory_response_invalid: 502,
  directory_response_too_large: 502,
});

function statusForCode(code) {
  return BUSINESS_STATUS[String(code || '')] || 0;
}

function businessError(code, detail) {
  const error = new Error(String(code));
  error.name = 'PopulationDirectoryError';
  error.code = String(code);
  error.status = statusForCode(code) || 500;
  if (detail) error.detail = String(detail);
  return error;
}

/** Which of the two pinned roots, if either, THIS machine is. Never inferred from the roster. */
function roleFor(assignment, selfInstanceId) {
  const self = String(selfInstanceId || '');
  const roots = (assignment && Array.isArray(assignment.coordinatorIds)) ? assignment.coordinatorIds : [];
  if (!self || !roots.length) return null;
  if (roots[0] === self) return 'primary';
  if (roots.length > 1 && roots[1] === self) return 'standby';
  return null;
}

/**
 * The ETag over EVERYTHING a directory page's identity depends on — the owner-pinned
 * assignment, this member's roster revision, the page query (`limit`/`after`/`instanceId`) and THIS
 * machine's own bounded directory entry `{instanceId, urls}`.
 *
 * WHY THE OWN ENTRY IS IN IT: the self row is ON the page, and its dial list can move WITHOUT a
 * roster-revision bump (a re-bind, a new LAN address, a dropped one). A tag that ignored it would
 * answer `304` for a page whose own row the client has never seen. It is folded in as a SHA-256
 * fingerprint over the canonical `{instanceId, urls}` — the SAME `normalizeMemberUrls` order the wire
 * row uses — so it is bounded, stable across calls, and O(1).
 *
 * It is computed from O(1) LOCAL state only (configuration, roster version, parsed query, own-entry
 * seam) — never by enumerating a row — which is what lets an early `If-None-Match` answer 304 with no
 * registry scan. No clock, no probe and no VOLATILE owner fact takes part: `health`/`lastSeenAt` are
 * not on the wire at all (see `_cachedFacts`), so they cannot silently invalidate — or falsely
 * validate — a page either.
 */
function directoryEtag(assignment, rosterVersion, query = null, authorityDigest = null) {
  if (!assignment) return '';
  const revision = Number(rosterVersion && rosterVersion.revision) || 0;
  const updatedAt = Number(rosterVersion && rosterVersion.updatedAt) || 0;
  // The caller's AUTHORITY digest, when it has one, so a local re-key does not move it.
  const digest = (storedAssignmentDigest({ assignment, digest: authorityDigest }) || '').slice(0, 16);
  if (!digest) return '';
  // The entity tag identifies THIS PAGE, not the collection. `limit`/`after`/`instanceId` change
  // which rows a caller is looking at, so a tag that ignored them would answer a `304` for a DIFFERENT
  // page — a client holding page 1's tag would be told page 2 is unchanged. The query key is folded in
  // from the ORIGINAL values, in a fixed order, so it cannot be reordered into the same tag.
  const key = query
    ? `|${Number(query.limit) || 0}|${String(query.after || '')}|${String(query.instanceId || '')}`
    : '';
  return `"pd-${digest}-${revision}-${updatedAt}${key}-${_selfEntryFingerprint()}"`;
}

/**
 * The SHA-256 (16-hex prefix) of THIS machine's own directory entry — one strict id plus at most
 * MAX_MEMBER_URLS bounded URLs, in the canonical order `normalizeMemberUrls` produces for the wire row.
 * Bounded and O(1): it reads the own-entry seam only (never a registry row), so the early-304 path
 * still enumerates nothing.
 */
function _selfEntryFingerprint() {
  const own = ownSelfEntry();
  const canonical = JSON.stringify({ instanceId: String(own.instanceId || ''), urls: normalizeMemberUrls(own.urls) });
  return crypto.createHash('sha256').update(canonical, 'utf8').digest('hex').slice(0, 16);
}

/**
 * The ONLY `If-None-Match` this machine will ever act on. It is the raw header value trimmed,
 * and only when it is a non-empty string inside MAX_IF_NONE_MATCH_LENGTH — a non-string (a duplicated
 * header arrives as an array), an empty value or an over-long one is `''` (no tag), never a coerced or
 * truncated one. A caller's tag is forwarded from HERE and never invented from local state.
 */
function parseIfNoneMatch(raw) {
  if (typeof raw !== 'string') return '';
  const value = raw.trim();
  if (!value || value.length > MAX_IF_NONE_MATCH_LENGTH) return '';
  return value;
}

/**
 * An ETag read off an upstream response, admitted only as a bounded, control-free ASCII token.
 * Anything else (empty, over-long, whitespace, CR/LF, non-ASCII) reads as "no etag": the value is
 * echoed to a client, so it is never raw upstream bytes.
 */
function safeEtag(value) {
  const text = String(value == null ? '' : value).trim();
  if (!text || text.length > MAX_ETAG_LENGTH) return '';
  return /^[\x21-\x7E]+$/.test(text) ? text : '';
}

/** The safe ETag of ONE fetch response, from a real Headers (`.get`) or a plain header object. */
function _responseEtag(res) {
  try {
    const headers = res && res.headers;
    if (!headers) return '';
    if (typeof headers.get === 'function') return safeEtag(headers.get('etag'));
    return safeEtag(headers.etag != null ? headers.etag : headers.ETag);
  } catch {
    return ''; // expected: a header table that refuses to be read is "no etag", never a thrown read
  }
}

/* ------------------------------------------------------------------------------------------------
 * Dependencies. The serving thread NEVER requires db.js directly (no raw SQL here); every read goes
 * through the injected owner client, exactly as lib/api/machines.js does.
 * ---------------------------------------------------------------------------------------------- */

let _deps = {
  configuration: null,
  listRows: null,
  isPoolMember: null,
  selfMember: null,
  sendAnnouncement: null,
  selfInstanceId: null,
  now: null,
  fetchImpl: null,
};

function _defaultDeps() {
  return {
    configuration: null,
    listRows: null,
    isPoolMember: null,
    selfMember: null,
    sendAnnouncement: null,
    selfInstanceId: null,
    now: null,
    fetchImpl: null,
  };
}

function configure(deps = {}) {
  _deps = { ..._deps, ...(deps && typeof deps === 'object' ? deps : {}) };
}

function _resetForTests() {
  _deps = _defaultDeps();
  poke.resetForTests(); // The sender's coalescing window and courtesy ledger are its own state
}

/** This machine's own id — '' rather than a throw before boot has primed identity. */
function selfInstanceId() {
  if (typeof _deps.selfInstanceId === 'function') {
    try { return String(_deps.selfInstanceId() || ''); } catch { return ''; } // expected: identity not ready
  }
  try {
    const identity = require('./instance-identity-access').getInstanceIdentity({ required: false });
    return (identity && identity.instanceId) || '';
  } catch {
    return ''; // expected: identity is not ready yet (early boot / pre-initDb)
  }
}

/**
 * The ONE owner-pinned assignment reader. It is the configuration cache facade (no I/O on this
 * path) so a read never races a store call; an unreadable/absent configuration reads as
 * UNAVAILABLE, which is `setup_required` — never a fleet-wide fallback discovery.
 */
function currentConfiguration() {
  if (typeof _deps.configuration === 'function') {
    try {
      const view = _deps.configuration();
      if (view && view.configured === true && view.assignment) return view;
    } catch { /* expected: an unreadable configuration is no configuration */ }
    return { configured: false, revision: 0, assignment: null, digest: null, updatedAt: 0 };
  }
  try {
    const facade = require('./population-configuration');
    return facade.currentPopulationConfiguration();
  } catch {
    return { configured: false, revision: 0, assignment: null, digest: null, updatedAt: 0 };
  }
}

/** The verified registered rows the composition closure supplies — never a roster read of our own. */
function listRows() {
  if (typeof _deps.listRows === 'function') {
    try {
      const rows = _deps.listRows();
      return Array.isArray(rows) ? rows : [];
    } catch {
      return []; // expected: an owner read that refused is "no verified row", never a fallback
    }
  }
  return [];
}

/**
 * The pool-membership predicate the composition closure supplies (the POOL STORE owns it — this
 * module never reads the pool file itself). An unreadable probe answers `false`: an unknown row is
 * never admitted to the directory.
 */
function isPoolMember(instanceId) {
  if (typeof _deps.isPoolMember !== 'function') return false;
  try { return !!_deps.isPoolMember(String(instanceId || '')); } catch { return false; }
}

function _rowFor(instanceId) {
  const wanted = String(instanceId || '');
  if (!wanted) return null;
  return listRows().find((row) => String((row && row.instanceId) || '') === wanted) || null;
}

/**
 * The ONE predicate for "this id is a VERIFIED, ENABLED, registered POOL MEMBER here" — an
 * unknown row, a disabled row and a row this machine does not hold as a pool member are all `null`.
 * The member-announcement receiver applies it to the authenticated SOURCE id, and the directory READ
 * applies it to a PEER caller's authenticated instance id before serving a page; a body/query/header
 * "actor" is never read by either.
 */
function _knownEnabledPoolRow(instanceId, probe) {
  const id = String(instanceId || '');
  if (!isStrictId(id)) return null;
  const row = _rowFor(id);
  if (!row || Number(row.enabled ?? 1) === 0) return null;
  if (typeof probe !== 'function' || !probe(id)) return null;
  return row;
}

/** The same predicate against THIS module's own pool-membership store. */
function isKnownEnabledPoolMember(instanceId) {
  return !!_knownEnabledPoolRow(instanceId, isPoolMember);
}


/**
 * THIS machine's own roster entry — the SAME `{instanceId, urls}` lib/api/machine-pool.js appends to
 * its roster (`selfUrls()`), never a lookup of a `machines` row for self.
 *
 * WHY THIS IS NOT `_rowFor(self)`: the `machines` table holds PEERS. It has no self row by design
 * (server/init/13.js seeds peers, and `replaceRosterMachines` never writes self), so `_rowFor(self)`
 * is permanently `null` — reading it produced an EMPTY url list, the join dropped the source, and the
 * target then filtered itself out and stored a membership set with nothing in it. Nothing here writes
 * a fake self row to paper over that: the own entry is read from the live composition seam.
 *
 * `urls` may legitimately be EMPTY (a loopback-only box binds nothing dialable). The caller decides:
 * `buildJoinMembers` refuses by name, while the directory read simply lists self with no dial URLs.
 */
function ownSelfEntry() {
  const fallbackId = selfInstanceId();
  if (typeof _deps.selfMember === 'function') {
    try {
      const raw = _deps.selfMember();
      if (raw && typeof raw === 'object') {
        const instanceId = String(raw.instanceId || '') || fallbackId;
        const displayName = String(raw.displayName || '').slice(0, MAX_DISPLAY_NAME_LENGTH);
        // This machine's OWN pin, when the own-roster seam publishes one, so a
        // box handed this entry can dial the source's LAN address FIRST under its pin. Omitted
        // (never `{}`) when the seam has none — the entry shape is unchanged for every other caller.
        const lanTls = normalizeLanTlsBlock(raw.lanTls);
        // This machine's OWN peer block rides the same entry, so a box handed it can
        // dial the signed lane and reach the relay origins it advertises. Omitted (never `{}`) when the
        // seam publishes none — the same "a member with no key is encoded without the key" rule.
        const peer = normalizePeerPinBlock(raw.peer);
        return {
          instanceId,
          urls: normalizeMemberUrls(raw.urls),
          ...(displayName ? { displayName } : {}),
          ...(lanTls ? { lanTls } : {}),
          ...(peer ? { peer } : {}),
        };
      }
    } catch {
      // expected: an unreadable own-entry accessor is "no dial URL", never an invented one
    }
  }
  return { instanceId: fallbackId, urls: [] };
}

/* ------------------------------------------------------------------------------------------------
 * The bounded join member set.
 * ---------------------------------------------------------------------------------------------- */

/**
 * The `members` a joining machine is handed: THIS machine (the source), the machine being joined, and
 * at most the two owner-pinned roots that are VERIFIED registered pool members here. A registry row
 * that is not a pool member (a legacy env-token row) is never advertised as a fellow member — the
 * box would dial it with the pool bearer and be refused.
 *
 * The SOURCE is REQUIRED (`selfMember`, from the live own-roster seam — see `ownSelfEntry`). A source
 * with no strict id or no dial URL cannot be contacted by the machine it is joining, so instead of
 * handing over a secret alongside a membership set that omits the source, this refuses BY NAME and the
 * caller stops BEFORE any code is spent or any token is handed over.
 *
 * With NO assignment there is nothing pinned to name, so the set is self + the joined machine (2) and
 * the caller reports the named setup-required state. It never falls back to a full roster.
 *
 * A configured root whose registry row is missing (or which is not a pool member here) is NOT silently
 * dropped: it is reported in `missingRoots` and `complete` goes false, so a caller can never claim a
 * complete configured membership it did not send.
 *
 * `displayName` rides the same closure: `normalizeMember` already reads it (bounded), and it is
 * carried ONLY when non-empty, so a receiver (db/parts/14-record-sync.js `upsertMachineRow`) never
 * stores '' over a name it already holds. The name is what a card is titled with; without it the
 * only label left is the dial URL.
 *
 * @returns {{ok: boolean, code: string,
 *            members: Array<{instanceId: string, urls: string[], displayName?: string}>,
 *            configured: boolean, complete: boolean, missingRoots: string[]}}
 */
function buildJoinMembers({ selfMember = null, newTarget, rows, isPoolMember: probe = null } = {}) {
  const configuration = currentConfiguration();
  const assignment = configuration.configured ? configuration.assignment : null;
  const member = typeof probe === 'function' ? probe : isPoolMember;
  const self = normalizeMember(selfMember || ownSelfEntry());
  if (!self) {
    // Never a fabricated self row, and never a membership set that quietly omits the source.
    return { ok: false, code: 'population_setup_required', reason: 'source_unreachable', members: [], configured: !!assignment, complete: false, missingRoots: [] };
  }
  const target = normalizeMember(newTarget);
  const out = [];
  const seen = new Set();
  const push = (instanceId, urls, displayName = '', lanTls = null, peerBlock = null) => {
    const id = String(instanceId || '');
    if (!isStrictId(id) || seen.has(id)) return;
    const normalized = normalizeMemberUrls(urls);
    if (!normalized.length) return;
    const name = String(displayName || '').slice(0, MAX_DISPLAY_NAME_LENGTH);
    // The row's OWN pin rides the join too (a hub's LAN url is the address it
    // hands over FIRST, and the joining box cannot dial it without the pin). Omitted when the row
    // holds none, so the member shape is unchanged for every unpinned row.
    const pin = normalizeLanTlsBlock(lanTls);
    // The row's OWN peer block (memberKey + relay origins) rides the join
    // too, so the joining box learns the signed lane and the relay origins from the same member row.
    const peer = normalizePeerPinBlock(peerBlock);
    seen.add(id);
    out.push({
      instanceId: id,
      urls: normalized,
      ...(name ? { displayName: name } : {}),
      ...(pin ? { lanTls: pin } : {}),
      ...(peer ? { peer } : {}),
    });
  };

  // THE SOURCE LEADS, AND ITS
  // URL ORDER IS PASSED THROUGH VERBATIM — no sort, no reordering, no "prettiest address first". A
  // hub's `selfUrls()` puts its LAN listener's https urls first (lib/api/machine-pool.js), and the
  // machine receiving this set dials `members[0].urls[0]` first: reordering here would send a box on
  // the hub's own LAN to the hub's WAN address, which is the exact path this code exists to avoid.
  // `normalizeMemberUrls` preserves the order it is handed (and caps at MAX_MEMBER_URLS), so the LAN
  // entries — being first — are the ones that survive the bound.
  push(self.instanceId, self.urls, self.displayName, self.lanTls, self.peer);
  if (target) push(target.instanceId, target.urls, target.displayName, target.lanTls, target.peer);

  const missingRoots = [];
  if (assignment) {
    for (const rootId of assignment.coordinatorIds || []) {
      if (seen.has(rootId)) continue; // already carried — the source itself, or the target
      if (out.length >= MAX_JOIN_MEMBERS) { missingRoots.push(rootId); continue; }
      const row = (Array.isArray(rows) ? rows : []).find((entry) => String((entry && entry.instanceId) || '') === rootId) || null;
      if (!row || !member(rootId)) { missingRoots.push(rootId); continue; } // VERIFIED registered pool member only
      // The join carries the row's ANNOUNCED urls — the rule right above ("the source leads, and
      // its URL order is passed through VERBATIM") is about the SOURCE's own order, and the dial
      // candidate list is neither verbatim nor complete (origin-deduped). `_dialUrlsFor` is the DIAL
      // order, read by `pinnedRootBase` below.
      push(rootId, announcedUrlsOf(row), row.displayName || row.display_name, row.lanTls, row.peer);
    }
  }

  return { ok: true, code: '', members: out, configured: !!assignment, complete: missingRoots.length === 0, missingRoots };
}

/* ------------------------------------------------------------------------------------------------
 * The shared narrow transport. Two FIXED paths, a whole-request deadline, a bounded response
 * read (streaming cap, never an unbounded `res.text()`), and `redirect: 'error'`.
 * ---------------------------------------------------------------------------------------------- */

/**
 * Read a fetch Response body with a hard byte ceiling, STREAMING (never `res.text()` on an unbounded
 * body). Over the ceiling is a named refusal, not a truncated parse.
 */
async function _readBoundedJson(res, limitBytes) {
  const raw = res && res.body;
  if (!raw || typeof raw.getReader !== 'function') {
    let text = '';
    try { text = await res.text(); } catch { throw businessError('directory_response_invalid'); }
    if (Buffer.byteLength(text, 'utf8') > limitBytes) throw businessError('directory_response_too_large');
    return _parseJsonObject(text);
  }
  const reader = raw.getReader();
  const chunks = [];
  let size = 0;
  for (;;) {
    const step = await reader.read();
    if (step.done) break;
    const chunk = step.value;
    size += chunk ? chunk.length : 0;
    if (size > limitBytes) {
      try { await reader.cancel(); } catch { /* expected: the ceiling already decided the answer */ }
      throw businessError('directory_response_too_large');
    }
    if (chunk) chunks.push(Buffer.from(chunk));
  }
  return _parseJsonObject(Buffer.concat(chunks).toString('utf8'));
}

function _parseJsonObject(text) {
  const raw = String(text == null ? '' : text);
  if (!raw.trim()) return {};
  let parsed = null;
  try { parsed = JSON.parse(raw); } catch { throw businessError('directory_response_invalid'); }
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
}

/**
 * The underlying transport code behind a `directory_transport_failed` — the
 * thrown error's own `code`, or the `code` on its `.cause` (a WHATWG `fetch` failure hides the
 * OS/transport error there). It is EVIDENCE, never a routing decision: the caller keeps treating the
 * refusal as `directory_transport_failed` (relay eligibility is unchanged), and this only lets the
 * refusal be NAMED (a pin mismatch, an ECONNREFUSED, a missing pin) instead of a bare transport fault.
 */
function _transportCauseCode(error) {
  const direct = _errorCodeString(error);
  return direct || _errorCodeString(error && error.cause);
}

function _errorCodeString(value) {
  if (!value || typeof value !== 'object') return '';
  const code = value.code;
  return code === undefined || code === null ? '' : String(code).trim();
}

/**
 * ONE bounded JSON round trip on a FIXED path. `body` is serialized here and its encoded length is
 * checked BEFORE any byte is sent, so an over-large request never reaches the wire.
 *
 * A `304` is not a redirect and not an error — it is the primary's own answer that the
 * client's tag is still current, so it is returned as `{ok: true, status: 304, body: null, etag}` and
 * its body is never parsed. Every other response carries the upstream ETag, admitted only through
 * `_responseEtag` (bounded, control-free ASCII) so a caller can never be handed raw upstream bytes.
 *
 * @returns {Promise<{ok: boolean, status: number, body: object|null, code: string, etag?: string}>}
 */
async function requestJson({ baseUrl, pathname, method = 'GET', headers = {}, body = null, query = '',
  deadlineMs = ANNOUNCEMENT_DEADLINE_MS, requestLimitBytes = MEMBER_BODY_LIMIT_BYTES,
  responseLimitBytes = DIRECTORY_RESPONSE_LIMIT_BYTES, fetchImpl = null } = {}) {
  const base = String(baseUrl || '').trim().replace(/\/+$/, '');
  if (!base) return { ok: false, status: 0, body: null, code: 'directory_unavailable' };
  // The fallback is the row-pinned fetch — the directory dials a member's
  // advertised base url, whose LAN https spelling is self-signed. An injected fetch still wins.
  const fetchFn = fetchImpl || _deps.fetchImpl || require('./peer-row-fetch').peerRowFetch;
  if (typeof fetchFn !== 'function') return { ok: false, status: 0, body: null, code: 'directory_unavailable' };
  const payload = body === null ? null : JSON.stringify(body);
  if (payload !== null && Buffer.byteLength(payload, 'utf8') > requestLimitBytes) {
    return { ok: false, status: 0, body: null, code: 'directory_request_too_large' };
  }
  // `AbortSignal.timeout` is the codebase's sanctioned non-timer deadline (see lib/api/machines.js):
  // it aborts the WHOLE fetch+body read, so this file adds no `setTimeout` site for a lint to own.
  const signal = typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
    ? AbortSignal.timeout(deadlineMs)
    : undefined;
  try {
    // Dial a <name>.localhost forward row on loopback (lib/loopback-dial.js)
    const res = await fetchFn(loopbackDialUrl(`${base}${pathname}${query || ''}`), {
      method,
      redirect: 'error',
      headers: {
        Accept: 'application/json',
        ...(payload === null ? {} : { 'Content-Type': 'application/json' }),
        ...headers,
      },
      body: payload === null ? undefined : payload,
      signal,
    });
    const status = Number((res && res.status) || 0) || 0;
    if (status >= 300 && status < 400 && status !== 304) return { ok: false, status, body: null, code: 'directory_redirect_refused' };
    const etag = _responseEtag(res);
    if (status === 304) {
      // The body of a 304 is never read or parsed: the status IS the answer.
      try { await res.body?.cancel(); } catch { /* expected: nothing to release, the status already decided */ }
      return { ok: true, status: 304, body: null, code: '', etag };
    }
    const parsed = await _readBoundedJson(res, responseLimitBytes);
    return { ok: !!res.ok, status, body: parsed, code: '', etag };
  } catch (error) {
    // A named refusal only: the transport's own message/stack/URL is never echoed.
    if (error && error.name === 'PopulationDirectoryError') {
      return { ok: false, status: 0, body: null, code: String(error.code) };
    }
    // The collapse to `directory_transport_failed` STAYS (it is what makes the
    // relay fallback eligible — RELAY_FALLBACK_CODES), but the underlying transport code rides along as
    // `cause`, so the refusal can be named ("cause machine_tls_pin_mismatch") instead of a bare fault.
    const cause = _transportCauseCode(error);
    return cause
      ? { ok: false, status: 0, body: null, code: 'directory_transport_failed', cause }
      : { ok: false, status: 0, body: null, code: 'directory_transport_failed' };
  }
}

/**
 * The pinned-root dial target for one root id: a VERIFIED registered row's own dial list. A caller
 * can never supply the URL — no arbitrary caller URL, no root fallback, no whole-fleet search.
 */
function pinnedRootBase(rootInstanceId) {
  const row = _rowFor(rootInstanceId);
  if (!row) return '';
  if (Number(row.enabled ?? 1) === 0) return '';
  const urls = _dialUrlsFor(row);
  if (!urls.length) return '';
  // LAN TLS identity: prefer the first dial url the row's OWN pin covers (the same LAN-first rule
  // lib/member-dial-candidates.js applies). A row can list a stale address FIRST in `urls` while its pin
  // advertises only the real LAN address, so dialling `urls[0]` would fail `machine_tls_pin_missing`
  // although the row held a valid pin.
  const pinned = _pinnedOrigins(row);
  if (pinned.size) {
    const covered = urls.find((url) => pinned.has(_originOrEmpty(url)));
    if (covered) return covered;
  }
  return urls[0];
}

/** The origins the row's own LAN pin was published for (empty when the row holds no pin). */
function _pinnedOrigins(row) {
  const out = new Set();
  const block = normalizeLanTlsBlock(row && row.lanTls);
  if (!block) return out;
  for (const url of block.urls || []) {
    const origin = _originOrEmpty(url);
    if (origin) out.add(origin);
  }
  return out;
}

function _originOrEmpty(url) {
  try {
    return new URL(String(url || '')).origin;
  } catch {
    return ''; // expected: an unparseable url names no origin, so it is never "covered" by a pin
  }
}

/* ------------------------------------------------------------------------------------------------
 * The ONE bounded membership announcement after a local join.
 * ---------------------------------------------------------------------------------------------- */

/**
 * The wire payload for one member. It names ONE id and its bounded URL list; there is no roster, no
 * version vector, no secret and no configuration echo anywhere in it.
 */
function buildAnnouncement({ assignment, targetInstanceId, member, authorityDigest = null }) {
  const normalized = normalizeMember(member);
  if (!normalized) throw businessError('directory_member_invalid');
  const digest = storedAssignmentDigest({ assignment, digest: authorityDigest }) || '';
  return {
    v: POPULATION_PROTOCOL,
    targetInstanceId: String(targetInstanceId || ''),
    assignmentDigest: digest,
    member: normalized,
  };
}

/** The safe directory state a pair/announce response carries — a state word and a code, nothing else. */
function directoryState(state, code) {
  const out = { state: String(state || 'pending') };
  if (code) out.code = String(code);
  return out;
}

/* ------------------------------------------------------------------------------------------------
 * THE DIRECTORY TRANSPORT LADDER.
 *
 * THE DEFECT. Every announcement and every read dialled exactly ONE address: `pinnedRootBase(target)`,
 * this machine's own registered ROW for the target. For a member whose row for its coordinator is the
 * HUB's ssh forward (`http://<hub>.localhost:<port>`, copied out of the hub's roster) nothing on the
 * member serves it: the dial is a loopback connection refusal, named `directory_transport_failed`, and
 * it stays that way forever. A member with no dialable row at all was refused `directory_unavailable`
 * without a single dial. Either way nothing reached the primary.
 *
 * THE FIX is the ladder the interest round already climbs (lib/population-runtime.js `sendInterest`,
 * same fallback codes, same link discovery, same identity rule:
 *   1. THE LINK, when the target IS the hub this box holds a CONTROL link to: the body travels as
 *      `population.directory_announce` / `population.directory_read` on that link and the hub runs its
 *      OWN receiver on the id the LINK authenticated, so a box never needs an inbound route to the hub.
 *   2. THE DIRECT DIAL at the target's own registered row url — the pre-existing, cheapest lane,
 *      unchanged (and still the only lane for a target that IS dialable).
 *   3. on a TRANSPORT-class refusal of that dial (and ONLY then): THE RELAY — the SAME bounded body as
 *      `relay.population.directory_announce` / `relay.population.directory_read`, one hop through the
 *      linked hub, which forwards it to the resolved target and the target runs it WITH THE ORIGINAL
 *      CALLER'S machine id (`lib/hub-bridge-ops.js` `createRelayOp` forwards `actor.machineInstanceId`)
 *      — so the receiver admits the MEMBER, never the hub.
 *
 * `pinnedRootBase` is therefore no longer a precondition of anything here: a target this machine holds
 * no dialable row for is exactly the case the relay exists for.
 * ---------------------------------------------------------------------------------------------- */

/** A plain object — the shape every wire answer on this path is read through. */
function _plainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Read ONE hub-bridge verdict (`{ok:true,result}` / `{ok:false,error:{code}}`) as a directory answer:
 * `{accepted:true, value}` when the hub took the call, `{accepted:false, value:null}` when it refused
 * the FRAME before dispatch (`LINK_PRE_DISPATCH_CODES`: an older hub answering `op_unknown`, a busy or
 * over-capacity hub, no link at all). Nothing ran in that second case, so the caller keeps its own
 * pre-existing fallback; every other verdict — a result, an op-level refusal, a post-dispatch
 * transport code — is FINAL and is never sent a second time over another transport.
 */
function _readLinkValue(verdict) {
  if (_plainObject(verdict) && verdict.ok === true) {
    return { accepted: true, value: _plainObject(verdict.result) ? verdict.result : null };
  }
  if (populationLink.linkCallAccepted(verdict)) {
    // A hop's own `cause` (the hub relays the caller's underlying transport
    // code) rides out on the resolved value — evidence, never a routing decision.
    const cause = _plainObject(verdict) && verdict.cause ? String(verdict.cause) : '';
    return {
      accepted: true,
      value: { ok: false, code: populationLink.linkVerdictCode(verdict), ...(cause ? { cause } : {}) },
    };
  }
  return { accepted: false, value: null };
}

/**
 * The RECEIVER's own answer (`{ok, code, directoryState}`), read identically on every lane: the direct
 * dial's parsed body and the link/relayed op's resolved value ARE the same object.
 */
function _announcementOutcome(payload, fallbackState, sent, cause = '') {
  const body = _plainObject(payload) ? payload : null;
  const hint = String(cause || (body && body.cause) || '');
  if (!body || body.ok !== true) {
    return {
      state: fallbackState,
      code: String((body && body.code) || 'directory_transport_failed'),
      sent,
      ...(hint ? { cause: hint } : {}),
    };
  }
  const state = body.directoryState && body.directoryState.state ? String(body.directoryState.state) : 'ok';
  return { state, code: String(body.code || ''), sent, ...(hint ? { cause: hint } : {}) };
}

/**
 * Learn the target's LAN pin over a WebPKI-verified
 * origin, so a member that holds no pin for its coordinator can still reach it.
 *
 * The coordinator's relay origin and its alias are https origins proven by `verifyOriginIdentity` (a 2xx
 * manifest whose `instanceId` is the target, fetched with the pool bearer) — the SSH `UpdateHostKeys`
 * model: keys are learned over an already-authenticated session. The shared helper
 * (`lib/verified-origin-identity.js`) does the proof, the fill-in-only write and the 60 s verdict cache.
 *
 * Called ONLY when the direct dial refused with `machine_tls_pin_missing` and the target row holds no
 * pin. Origins: the target row's `peer.relayOrigins`, plus the coordinator alias when the target IS
 * `assignment.coordinatorIds[0]`. The test injects `transport.verifyOriginIdentity` / `transport.
 * upsertMachineRow` (and may inject `transport.learnIdentityFromVerifiedOrigin` outright).
 *
 * @returns {Promise<boolean>} true when a pin was actually learned (the caller retries the direct dial)
 */
async function _learnPinFromVerifiedOrigins({ assignment, target, transport, cause }) {
  if (String(cause || '') !== 'machine_tls_pin_missing') return false;
  const row = _rowFor(target);
  if (row && normalizeLanTlsBlock(row.lanTls)) return false; // already pinned — nothing to learn
  const relayOrigins = row && row.peer && Array.isArray(row.peer.relayOrigins) ? row.peer.relayOrigins : [];
  const roots = assignment && Array.isArray(assignment.coordinatorIds) ? assignment.coordinatorIds : [];
  const alias = String(roots[0] || '') === String(target)
    ? _coordinatorAliasOrigin(relayOrigins)
    : '';
  const origins = [...relayOrigins, ...(alias ? [alias] : [])];
  if (!origins.length) return false;
  const learn = transport && typeof transport.learnIdentityFromVerifiedOrigin === 'function'
    ? transport.learnIdentityFromVerifiedOrigin
    : require('./verified-origin-identity').learnIdentityFromVerifiedOrigin;
  const result = await learn(target, origins, {
    verifyOriginIdentity: transport && transport.verifyOriginIdentity,
    upsertMachineRow: transport && transport.upsertMachineRow,
    rowFor: () => _rowFor(target),
  });
  return !!(result && result.learned && result.learned.lanTls === true);
}

/** The coordinator alias anchor, resolved lazily so this module gains no require cycle. */
function _coordinatorAliasOrigin(relayOrigins) {
  try {
    const { coordinatorAliasOrigin } = require('./member-dial-candidates');
    const { ownRelayOrigins } = require('./peer-identity');
    return coordinatorAliasOrigin({ relayOrigins, ownRelayOrigins: ownRelayOrigins() });
  } catch {
    return ''; // expected: no alias wiring in this tree ⇒ the relay origins are the only origins tried
  }
}

/**
 * The announcement ladder: ONE bounded body, up to three lanes, in the order above. `fallbackState` is
 * the state word this caller reports when the target never took the call ('pending' for a leaf
 * announcing to its primary, 'partial' for a primary relaying to its standby). Never throws.
 *
 * @returns {Promise<{state: string, code: string, sent: number}>}
 */
async function _announceOverLadder({ assignment, targetInstanceId, member, headers = {}, transport = null, fallbackState, authorityDigest = null }) {
  const target = String(targetInstanceId || '');
  if (!target) return { state: fallbackState, code: 'directory_unavailable', sent: 0 };
  let payload = null;
  try { payload = buildAnnouncement({ assignment, targetInstanceId: target, member, authorityDigest }); } catch (error) {
    return { state: fallbackState, code: String((error && error.code) || 'directory_member_invalid'), sent: 0 };
  }

  const linked = populationLink.isLinkedHub(target);
  if (linked) {
    // LANE 1: the target IS the hub this box holds a CONTROL link to. The hub runs the receiver on the
    // identity the LINK authenticated — no inbound route to the hub is needed.
    const verdict = await populationLink.callLinkedHub(populationLink.DIRECTORY_ANNOUNCE_OP, payload, target, ANNOUNCEMENT_DEADLINE_MS);
    const answer = _readLinkValue(verdict);
    if (answer.accepted) return _announcementOutcome(answer.value, fallbackState, 1);
    // The hub never ran it (an older hub answering `op_unknown`, a busy hub, a refused frame): fall
    // through to the pre-existing dial below, so a mixed-version pool keeps working.
  }

  // LANE 2: the DIRECT dial at the target's own registered row url — the pre-existing lane, unchanged.
  const base = pinnedRootBase(target);
  const send = transport && typeof transport.postMember === 'function'
    ? transport.postMember
    : (args) => requestJson({ ...args, pathname: DIRECTORY_MEMBER_PATH, method: 'POST' });
  let direct = null;
  try {
    direct = base
      ? await send({ baseUrl: base, body: payload, headers })
      : { ok: false, status: 0, body: null, code: 'directory_unavailable' };
  } catch {
    // REPORT via the named refusal below: a transport that throws is a transport failure, exactly as
    // `requestJson` classifies its own catch — never a thrown read/announce on a caller's path.
    direct = { ok: false, status: 0, body: null, code: 'directory_transport_failed' };
  }
  if (direct && direct.ok) return _announcementOutcome(direct.body, fallbackState, 1);

  let code = String((direct && direct.code) || 'directory_transport_failed');
  const sent = base ? 1 : 0;
  // The direct dial's own transport `cause` rides out with the refusal.
  let directCause = direct && direct.cause ? String(direct.cause) : '';
  // Lane 2 refused for a MISSING PIN and the target row holds none — learn the pin over a
  // WebPKI-verified origin (relay/alias) and retry lane 2 ONCE. Nothing else about the ladder moves.
  if (await _learnPinFromVerifiedOrigins({ assignment, target, transport, cause: directCause })) {
    let retried = null;
    try {
      retried = base
        ? await send({ baseUrl: base, body: payload, headers })
        : { ok: false, status: 0, body: null, code: 'directory_unavailable' };
    } catch {
      retried = { ok: false, status: 0, body: null, code: 'directory_transport_failed' };
    }
    if (retried && retried.ok) return _announcementOutcome(retried.body, fallbackState, 1);
    code = String((retried && retried.code) || 'directory_transport_failed');
    directCause = retried && retried.cause ? String(retried.cause) : '';
  }
  // A TYPED answer is FINAL — and so is a target whose LINK lane was already tried above (relaying to
  // it would be a second hop to the same machine).
  if (!RELAY_FALLBACK_CODES.includes(code) || linked) {
    return { state: fallbackState, code, sent, ...(directCause ? { cause: directCause } : {}) };
  }

  // LANE 3: the RELAY — the SAME body, one hop through the linked hub, run on the target as THIS box.
  const verdict = await populationLink.callRelayed(populationLink.DIRECTORY_ANNOUNCE_OP, payload, target, ANNOUNCEMENT_DEADLINE_MS);
  const answer = _readLinkValue(verdict);
  // A relay frame the hub refused BEFORE dispatch proves nothing ran, so the direct dial's own refusal
  // is the honest answer; every other verdict is the outcome.
  if (!answer.accepted) return { state: fallbackState, code, sent, ...(directCause ? { cause: directCause } : {}) };
  return _announcementOutcome(answer.value, fallbackState, 1, directCause);
}

/**
 * ONE fixed announcement that this member joined, sent to the pinned PRIMARY. `source` is a
 * non-coordinator leaf: it has no local directory to record into (the primary owns the fleet view),
 * so this is the only request it makes. The primary relays the same ONE row to its standby.
 *
 * A standby source dials the primary too — it is not the primary, and the primary's relay is
 * idempotent on the standby (the same exact row).
 *
 * The delivery is the LADDER above, so a primary this machine cannot dial directly is
 * still reached one hop through the linked hub.
 *
 * @returns {Promise<{state: string, code: string, sent: number}>} — never throws.
 */
async function announceToPrimary({ assignment, member, headers = {}, transport = null, authorityDigest = null } = {}) {
  return _announceOverLadder({
    assignment,
    targetInstanceId: assignment.coordinatorIds[0],
    member,
    headers,
    transport,
    fallbackState: 'pending', authorityDigest,
  });
}

/**
 * This member's ONE fixed announcement. A primary already holds the row locally (it just wrote
 * it) and forwards the same ONE row to its standby; every other member forwards to the primary. A
 * machine with no owner-pinned assignment sends NOTHING and says so by name.
 *
 * Never throws: a directory failure must not turn a completed local join into an error (the
 * pair stays locally joined with an honest `pending`/`partial` directory state).
 */
async function announceMembership({ member, headers = {}, transport = null } = {}) {
  const configuration = currentConfiguration();
  if (!configuration.configured || !configuration.assignment) {
    return { state: 'setup_required', code: 'population_setup_required', sent: 0 };
  }
  const assignment = configuration.assignment;
  const role = roleFor(assignment, selfInstanceId());
  const authorityDigest = storedAssignmentDigest(configuration);
  if (role === 'primary') {
    const standbyId = assignment.coordinatorIds[1];
    if (!standbyId) return { state: 'ok', code: '', sent: 0 };
    return relayToStandby({ assignment, standbyId, member, headers, transport, authorityDigest });
  }
  return announceToPrimary({ assignment, member, headers, transport, authorityDigest });
}

/**
 * The PRIMARY's exactly-once relay of the same ONE row to its standby. No root-to-root loop: only a
 * primary calls this, and only for the standby named by its own pinned assignment.
 *
 * The same LADDER, so a standby this primary cannot dial directly is still reached one
 * hop through the linked hub — and the standby's own `directory_source_not_primary` rule still admits
 * the row because the RELAY preserves the originating machine id (the primary).
 */
async function relayToStandby({ assignment, standbyId, member, headers = {}, transport = null, authorityDigest = null } = {}) {
  const target = String(standbyId || '');
  if (!target) return { state: 'ok', code: '', sent: 0 };
  return _announceOverLadder({
    assignment,
    targetInstanceId: target,
    member,
    headers,
    transport,
    fallbackState: 'partial', authorityDigest,
  });
}

/* ------------------------------------------------------------------------------------------------
 * The receiver side of one directory member upsert.
 * ---------------------------------------------------------------------------------------------- */

/** A receiver must be a configured root. Anything else is a NAMED refusal, never a local write. */
function requireReceiverRole() {
  const configuration = currentConfiguration();
  if (!configuration.configured || !configuration.assignment) {
    throw businessError('population_setup_required');
  }
  const role = roleFor(configuration.assignment, selfInstanceId());
  if (role !== 'primary' && role !== 'standby') throw businessError('directory_role_unavailable');
  // The AUTHORITY digest — the ids a local re-key never touches — never the working list.
  return { assignment: configuration.assignment, role, digest: storedAssignmentDigest(configuration) };
}

/**
 * The FULL receiver-side validation, in order, so a malformed or misdirected announcement is
 * refused by NAME before any local state moves. The authenticated `peerInstanceId` is the ONLY
 * source of the source identity — a body/query/header "actor" is never read.
 *
 * `requireOwnId` is set by the RELAYED lane (`population.directory_announce`,
 * which knows which box the hub is speaking for). The row must then name the SOURCE machine itself:
 * a member authors its own record and nothing else. The direct HTTP lane leaves it unset — a primary's
 * copy of a third party's row legitimately arrives there, and a standby accepts only that primary
 * (`directory_source_not_primary` below is its rule).
 */
function validateMemberUpsert({ body, peerInstanceId, isPoolMember, requireOwnId = false }) {
  const source = String(peerInstanceId || '');
  if (!isStrictId(source)) throw businessError('directory_peer_required');
  const { assignment, role, digest: authorityDigest } = requireReceiverRole();
  if (Number(body && body.v) !== POPULATION_PROTOCOL) throw businessError('directory_protocol_invalid');
  const target = String((body && body.targetInstanceId) || '');
  if (target !== selfInstanceId()) throw businessError('directory_target_mismatch');
  const digest = authorityDigest || '';
  if (!digest || String((body && body.assignmentDigest) || '') !== digest) {
    throw businessError('directory_assignment_mismatch');
  }
  // The source must be a VERIFIED, ENABLED pool member row this machine already holds. An unknown
  // source cannot self-enroll.
  if (!_knownEnabledPoolRow(source, isPoolMember)) throw businessError('directory_source_unknown');
  // A standby accepts the PRIMARY's relay only: a root-to-root loop is refused, so a standby can
  // never be steered by another standby.
  if (role === 'standby' && source !== assignment.coordinatorIds[0]) {
    throw businessError('directory_source_not_primary');
  }
  const member = normalizeMember(body && body.member);
  if (!member) throw businessError('directory_member_invalid');
  // On the RELAYED lane the row must be the SENDING machine's own. The relay knows
  // the source box, so this is what stops a hub (or anyone holding a link) from writing an arbitrary
  // member's row under the caller's identity. It is the PRIMARY's rule: a standby's copy arrives from
  // the pinned primary and names a third party, which is exactly what `directory_source_not_primary`
  // above admits.
  if (requireOwnId === true && role === 'primary' && member.instanceId !== source) {
    throw businessError('directory_source_not_member');
  }
  // A root never accepts a row for itself through this route: it is already its own directory.
  if (member.instanceId === selfInstanceId()) throw businessError('directory_member_invalid');
  return { assignment, role, source, member };
}

/**
 * The local apply — upsert ONE registry row and admit it to the pool membership set. A row that
 * is ALREADY exactly what arrived is a no-op replay: no version bump, no registry-changed notify.
 *
 * The write is the closed member projection only (`instanceId`/`displayName`/`url`/`urls`); a
 * request can never set `enabled`, `trust`, `owner`, `reach`, `role` or `memdaUrl`.
 *
 * When the member carries a `rev`, it is the ONE merge rule — newest revision
 * wins. The write is material only when `member.rev` is greater than the stored `record_rev`, and it
 * then writes the address facts AND `record_rev`. A `rev` that is not newer is a named stale write
 * (`{applied:false, replayed:false, stale:true}`) that moves nothing at all. A member WITHOUT a `rev`
 * (a legacy peer, or the hub-bridge demand paths) applies exactly as it did before. The member's own
 * id is still the only id its record may name (the caller's check, `validateMemberUpsert`), and a
 * CHANGED `peer.memberKey` still needs the manifest proof — the peer block is written here without
 * `peerSource: 'manifest'`, so a first key is stored and a different one is refused.
 *
 * An EQUAL `rev` is not automatically stale. A row that only
 * FILLS IN identity the stored row lacks — an incoming `lanTls` where the stored row has none, or an
 * incoming `peer.memberKey` where the stored row has none — is applied (the missing blocks are written;
 * `record_rev` is unchanged). A row can be stored at a rev from an earlier read (no pin, no key) and
 * the same rev then arrive WITH them. A `rev < storedRev` is
 * still stale, and an equal rev that would CHANGE an existing pin or memberKey is still stale — moving a
 * pin is the member-key proof's job, not this rule's.
 */
async function applyMemberUpsert({ member, db, pool, noteRegistryChanged }) {
  if (!db || typeof db.upsertMachineRow !== 'function' || !pool) throw businessError('directory_unavailable');
  // A relay host is a phone ingress, never a peer
  // carrier, so a roster member dialled there would 401 on every call. Same refusal as every other machine-URL write site.
  if ((member.urls || []).some((url) => machineUrlIsPhoneIngress(url))) throw businessError(MACHINE_URL_PHONE_INGRESS);
  const before = _rowFor(member.instanceId);
  const rev = normalizeRecordRev(member.rev);
  const storedRev = before ? normalizeRecordRev(before.recordRev) : 0;
  const pin = normalizeLanTlsBlock(member.lanTls);
  const beforePin = before ? normalizeLanTlsBlock(before.lanTls) : null;
  const incomingKey = member.peer && typeof member.peer.memberKey === 'string' ? member.peer.memberKey.trim() : '';
  const storedKey = before && before.peer && typeof before.peer.memberKey === 'string' ? String(before.peer.memberKey).trim() : '';
  // The EQUAL-rev fill-in carve-out — a row is NOT stale when it only fills identity the stored row
  // lacks (pin, memberKey, or a VERIFIED `{encKey, encKeySig}` pair); a row that would CHANGE one is stale.
  const fillsPin = !!pin && !beforePin;
  const fillsKey = !!incomingKey && !storedKey;
  const changesPin = !!pin && !!beforePin && JSON.stringify(pin) !== JSON.stringify(beforePin);
  const changesKey = !!incomingKey && !!storedKey && incomingKey !== storedKey;
  const incomingEnc = member.peer && member.peer.encKey && member.peer.encKeySig ? member.peer : null;
  const encFilled = !!incomingEnc && !(before && before.peer && before.peer.encKey) && !changesKey && verifyEncKey({ instanceId: member.instanceId, encKey: String(incomingEnc.encKey).trim(), encKeySig: String(incomingEnc.encKeySig).trim(), memberKey: incomingKey || storedKey });
  const fillIn = rev > 0 && rev === storedRev && (fillsPin || fillsKey || encFilled) && !changesPin && !changesKey;
  if (rev && rev <= storedRev && !fillIn) return { applied: false, replayed: false, stale: true };
  // `_dialUrlsFor` is now the ORDER (LAN first, relay ingresses dropped), so this
  // comparison — "did the announcement carry different urls than the row we hold?" — reads the row's
  // ANNOUNCED urls, the earlier body of `_dialUrlsFor`. Comparing against the candidate list would
  // make every re-announcement look material and re-bump the roster on every round.
  const currentUrls = before ? announcedUrlsOf(before) : [];
  const sameUrls = before
    && currentUrls.length === member.urls.length
    && currentUrls.every((url, index) => url === member.urls[index]);
  const sameName = before ? String(before.displayName || '') === member.displayName : false;
  // A pin the receiver does NOT hold yet is a MATERIAL change even when the
  // urls and the name are byte-identical — the receiver can hold the LAN url but never have run the
  // join, so it never learned the pin. A pin that is ABSENT is never a change: an
  // announcement that carries none must not re-bump the roster on every round, and can never erase a
  // stored pin (the store's CASE guard would keep it anyway).
  // The normalized block carries the SPKI too, so
  // this comparison moves a pin whose SPKI changed (or is newly present over a legacy stored row) even
  // when the fingerprint and urls are byte-identical — and a legacy block with no SPKI still compares
  // by fingerprint+urls exactly as before. The one carve-out is the fact that made an otherwise
  // unchanged row re-bump on every renewal: once BOTH sides know the KEY, a same-key re-issue (same
  // `spki`, new `fingerprint`) is NOT a moved pin.
  const sameKnownKey = Boolean(pin && pin.spki && beforePin && beforePin.spki && pin.spki === beforePin.spki);
  const pinMoved = !!pin && !sameKnownKey
    && JSON.stringify(pin) !== JSON.stringify(beforePin);
  // A strictly newer revision is material ON ITS OWN — it is the fact that the address facts are
  // the current ones, and it is what advances the stored `record_rev` past the copy we hold.
  const material = !before || !sameUrls || !sameName || pinMoved || fillsKey || encFilled || rev > storedRev;
  if (material) {
    await db.upsertMachineRow({
      instanceId: member.instanceId,
      displayName: member.displayName,
      url: member.urls[0],
      urls: member.urls,
      lanTls: pin || undefined,
      peer: member.peer,
      recordRev: rev || undefined,
    });
    await pool.addMember(member.instanceId);
    const roster = await pool.bumpRoster(selfInstanceId());
    if (typeof noteRegistryChanged === 'function') noteRegistryChanged();
    // Only a MATERIAL write reaches here, so an identical re-announce never pokes; the ROOT nudges its members, fire-and-forget (no-op on every non-root).
    poke.pokeMembers(Number((roster && roster.revision) || 0) || rev || 0).catch(() => { /* expected: the fan-out reports each target's own refusal */ });
  }
  return { applied: material, replayed: !material };
}

/* ------------------------------------------------------------------------------------------------
 * The demand-only paged directory read.
 * ---------------------------------------------------------------------------------------------- */


/**
 * The local snapshot, keyset-paginated by instance id (stable across calls), filtered to THIS
 * pool's members plus self. No env/reach peer is ever listed, and no total count is invented.
 *
 * `measure` is the caller's OWN encoder for the page it is about to send: the composition (the
 * API layer) passes a closure that serializes the ACTUAL response payload — envelope included — so the
 * budget is the bytes on the wire, not the rows alone. It is optional so the pure helper keeps its
 * row-only meaning for callers that have no envelope of their own.
 */
function localPage({ limit, after, instanceId, isPoolMember: probe = null, maxBytes = DIRECTORY_PAGE_BYTE_LIMIT, measure = null } = {}) {
  const member = typeof probe === 'function' ? probe : isPoolMember;
  // THIS machine appears in its own directory through the SAME own-roster entry the join
  // uses — never through a `machines` row for self, which does not exist.
  const own = ownSelfEntry();
  const rows = listRows()
    .filter((row) => {
      const id = String((row && row.instanceId) || '');
      if (!id) return false;
      // An id outside the module's own strict shape cannot be a member of this directory and
      // cannot be paged to (a cursor is a strict id), so it is not a row here either.
      if (!isStrictId(id)) return false;
      if (own.instanceId && id === own.instanceId) return false; // the own entry stands in for this id
      return member(id);
    })
    .map(projectRow);
  if (own.instanceId) {
    // This machine's own row on its own page carries the same identity/reach facts (`lanTls`,
    // `peer`) any other row does — omitted when the own-roster seam publishes none.
    rows.push({
      instanceId: own.instanceId,
      displayName: '',
      urls: [...own.urls],
      ...(own.lanTls ? { lanTls: own.lanTls } : {}),
      ...(own.peer ? { peer: own.peer } : {}),
    });
  }
  rows.sort((a, b) => (a.instanceId < b.instanceId ? -1 : a.instanceId > b.instanceId ? 1 : 0));
  if (instanceId) return { rows: rows.filter((row) => row.instanceId === instanceId), nextCursor: '' };
  const start = after ? rows.findIndex((row) => row.instanceId > String(after)) : 0;
  if (after && start < 0) return { rows: [], nextCursor: '' };
  const sliced = rows.slice(start, start + limit);
  // A cursor exists exactly when the slice ARRIVED full: a short page is the last page, and a page
  // shortened by the byte fit is by definition not the last one.
  return fitPageToByteLimit(sliced, maxBytes, sliced.length === limit, measure);
}

/**
 * The page's ACTUAL encoded size is what has to fit the transport's response cap, and
 * `limit: 50` with a long display name and three long URLs does not (50 x ~3.4 KiB ≈ 170 KiB). Rather
 * than hand a page to a reader that will refuse it (`directory_response_too_large`, losing the whole
 * page), the page is MEASURED and shrunk until it fits.
 *
 * The cursor is recomputed from the LAST EMITTED row every time, so the next page continues exactly
 * where this one stopped: no row is ever stranded between two pages and none is returned twice. The
 * row projection is bounded by construction (id <= 160 + display name <= 200 + 3 x 1000 chars), so a
 * single row always fits and the loop terminates — and the one-row case is returned as-is rather than
 * truncating a row into something that is not the member it claims to be.
 *
 * "more rows follow" is BOTH halves of the window rule, and the second half is load-bearing: a window
 * that arrived FULL is not the last page (`moreRowsFollow`), and a window the byte fit SHORTENED is
 * not the last page either — rows were just dropped from it. Reporting no cursor for a trimmed window
 * (the `slice.length === limit` flag alone) ended the reader's walk with the dropped rows unserved,
 * which is exactly the loss this function exists to prevent.
 *
 * `measure(rows, nextCursor)` is the caller's real encoder — the API layer passes a closure over
 * the ACTUAL page payload, so the budget covers the envelope (ok/members/nextCursor/revision/etag/
 * proxiedFrom), not just the rows. With no measurer supplied the helper keeps its row-only meaning.
 *
 * A ONE-ROW window that still does not fit is never handed over as if it did: `oversized: true` is
 * returned with no rows, and the caller refuses by NAME (`directory_response_too_large`). Rows are
 * never truncated, sliced or rewritten to fit.
 */
function fitPageToByteLimit(page, maxBytes, moreRowsFollow = false, measure = null) {
  let rows = Array.isArray(page) ? [...page] : [];
  const window = rows.length;
  const sizeOf = typeof measure === 'function'
    ? measure
    : (candidate) => Buffer.byteLength(JSON.stringify(candidate), 'utf8');
  for (;;) {
    const last = rows[rows.length - 1];
    const trimmed = rows.length < window;
    const nextCursor = (moreRowsFollow || trimmed) && last ? last.instanceId : '';
    if (!rows.length) return { rows, nextCursor: '', oversized: false };
    if (sizeOf(rows, nextCursor) <= maxBytes) return { rows, nextCursor, oversized: false };
    if (rows.length === 1) return { rows: [], nextCursor: '', oversized: true };
    rows = rows.slice(0, rows.length - 1);
  }
}

/** `limit` is the ORIGINAL decimal 1..50 (default 25). `'0'`, `'1.5'`, `'-1'` are refused. */
function parseLimit(raw) {
  if (raw === null || raw === undefined || raw === '') return DIRECTORY_PAGE_DEFAULT;
  const text = String(raw);
  if (!/^[0-9]{1,2}$/.test(text)) throw businessError('directory_query_invalid');
  const value = Number(text);
  if (!Number.isSafeInteger(value) || value < 1 || value > DIRECTORY_PAGE_MAX) throw businessError('directory_query_invalid');
  return value;
}


/**
 * One exact member lookup on the PINNED PRIMARY only — the seam a future bridge demand path
 * uses. It performs at most ONE read (this machine's own snapshot when it is a root, else exactly one
 * read from the known primary) and never searches the whole fleet.
 *
 * The answer is ATTESTED MEMBERSHIP METADATA, not a per-device crypto proof: the primary is trusted
 * only for the id it was asked about, and the row it returns must carry that exact id and the closed
 * member shape. A mismatched or malformed answer is a NAMED refusal with no cache write, no upsert
 * and no second root query behind it.
 */
async function lookupMember(instanceId, { headers = {}, transport = null } = {}) {
  const id = String(instanceId || '');
  if (!isStrictId(id)) return { ok: false, code: 'directory_query_invalid' };
  const configuration = currentConfiguration();
  if (!configuration.configured || !configuration.assignment) return { ok: false, code: 'population_setup_required' };
  const assignment = configuration.assignment;
  const role = roleFor(assignment, selfInstanceId());
  if (role === 'primary' || role === 'standby') {
    const page = localPage({ limit: 1, after: '', instanceId: id });
    if (page.oversized) return { ok: false, code: 'directory_response_too_large' };
    if (!page.rows.length) return { ok: false, code: 'directory_member_unknown' };
    const local = attestedMember(page.rows[0], id);
    return local ? { ok: true, member: local } : { ok: false, code: 'directory_response_invalid' };
  }
  const base = pinnedRootBase(assignment.coordinatorIds[0]);
  if (!base) return { ok: false, code: 'directory_unavailable' };
  const get = transport && typeof transport.getDirectory === 'function'
    ? transport.getDirectory
    : (args) => requestJson({ ...args, pathname: DIRECTORY_PATH, method: 'GET' });
  const res = await get({ baseUrl: base, query: `?instanceId=${encodeURIComponent(id)}`, headers });
  if (!res || !res.ok) {
    return { ok: false, code: String((res && res.code) || 'directory_transport_failed'), ...(res && res.cause ? { cause: String(res.cause) } : {}) };
  }
  const rows = Array.isArray(res.body && res.body.members) ? res.body.members : [];
  if (!rows.length) return { ok: false, code: 'directory_member_unknown' };
  // rows[0] is admitted ONLY when its raw instanceId is the id that was asked for and
  // the row normalizes to the closed member projection — a primary that answers a different row (or a
  // malformed one) is refused by name, never merged, cached or re-asked elsewhere.
  const member = attestedMember(rows[0], id);
  return member ? { ok: true, member } : { ok: false, code: 'directory_response_invalid' };
}

/* ------------------------------------------------------------------------------------------------
 * THE PAGED READ OVER THE SAME LADDER.
 * ---------------------------------------------------------------------------------------------- */

/** The target's own GET answer (the direct dial's `requestJson` result) as this walk's page shape. */
function _pageFromDirectAnswer(res) {
  if (!_plainObject(res)) return { ok: false, code: 'directory_transport_failed' };
  const etag = safeEtag(res.etag);
  // A `304` is the target's own answer that the tag is still current: it is the WHOLE answer, and no
  // body is read to discover it.
  if (res.status === 304) return { ok: true, status: 304, members: [], nextCursor: '', etag };
  // The underlying transport `cause` requestJson attached rides out with the
  // refusal, so a read that failed on a pin mismatch is named rather than a bare transport fault.
  if (res.ok !== true) return { ok: false, code: String(res.code || 'directory_transport_failed'), ...(res.cause ? { cause: String(res.cause) } : {}) };
  const body = _plainObject(res.body) ? res.body : {};
  return {
    ok: true,
    status: 200,
    members: Array.isArray(body.members) ? body.members : [],
    nextCursor: typeof body.nextCursor === 'string' && body.nextCursor ? body.nextCursor : '',
    // The upstream tag is admitted only through the shared bounded reader — never raw peer bytes.
    etag: safeEtag(body.etag) || etag,
  };
}

/**
 * The op's resolved value as a page. A SUCCESS is the page shape itself
 * (`{status: 200|304, members, nextCursor, etag}` — no `ok` field); a
 * REFUSAL is `{ok:false, code}`. The status is what tells them apart: a page without a 200/304 status
 * is not a page, and is refused by name rather than read as an empty directory.
 */
function _pageFromOpAnswer(value) {
  if (!_plainObject(value)) return { ok: false, code: 'directory_response_invalid' };
  // A link/relayed op's own `cause` (the hub relays the caller's transport
  // code) rides out unchanged — evidence, never a routing decision.
  if (value.ok === false) return { ok: false, code: String(value.code || 'directory_transport_failed'), ...(value.cause ? { cause: String(value.cause) } : {}) };
  const status = Number(value.status) || 0;
  if (status === 304) return { ok: true, status: 304, members: [], nextCursor: '', etag: safeEtag(value.etag) };
  if (status !== 200) return { ok: false, code: 'directory_response_invalid' };
  return {
    ok: true,
    status: 200,
    members: Array.isArray(value.members) ? value.members : [],
    nextCursor: typeof value.nextCursor === 'string' && value.nextCursor ? value.nextCursor : '',
    etag: safeEtag(value.etag),
  };
}

/**
 * ONE page of the directory read over the announce ladder's own three lanes: the LINK when the target
 * IS the linked hub, else the DIRECT dial at the target's row url, else (on a transport-class refusal)
 * the RELAY. `args` is the read's closed query (`{after, limit, ifNoneMatch}`) and is passed to the op
 * lanes verbatim; the direct lane spells the same query as the GET route does.
 *
 * @returns {Promise<{ok: boolean, status?: number, members?: object[], nextCursor?: string, etag?: string, code?: string}>}
 */
async function _readPageOverLadder({ target, assignment = null, args, headers = {}, transport = null }) {
  const linked = populationLink.isLinkedHub(target);
  if (linked) {
    const verdict = await populationLink.callLinkedHub(populationLink.DIRECTORY_READ_OP, args, target, ANNOUNCEMENT_DEADLINE_MS);
    const answer = _readLinkValue(verdict);
    // The hub took the call: its answer (a page or the target's own typed refusal) is FINAL.
    if (answer.accepted) return _pageFromOpAnswer(answer.value);
    // The hub never ran it: fall through to the pre-existing dial below.
  }

  const base = pinnedRootBase(target);
  const get = transport && typeof transport.getDirectory === 'function'
    ? transport.getDirectory
    : (callArgs) => requestJson({ ...callArgs, pathname: DIRECTORY_PATH, method: 'GET' });
  const search = new URLSearchParams();
  search.set('limit', String(args.limit));
  if (args.after) search.set('after', args.after);
  // The client's own tag travels as the header the route reads — the same spelling the route's own
  // non-root branch forwards (`If-None-Match`), so a direct page can be answered `304` at all.
  const directHeaders = args.ifNoneMatch ? { ...headers, 'If-None-Match': String(args.ifNoneMatch) } : headers;
  let direct = null;
  try {
    direct = base
      ? await get({ baseUrl: base, query: `?${search.toString()}`, headers: directHeaders })
      : { ok: false, status: 0, body: null, code: 'directory_unavailable' };
  } catch {
    // REPORT via the named refusal below — the same disposition as the announce ladder's own catch.
    direct = { ok: false, status: 0, body: null, code: 'directory_transport_failed' };
  }
  const page = _pageFromDirectAnswer(direct);
  if (page.ok) return page;
  let code = String(page.code || 'directory_transport_failed');
  let cause = page.cause ? String(page.cause) : '';
  // The same pin-bootstrap retry as the announce ladder — a read refused for a missing pin
  // learns the pin over a verified relay/alias origin and retries the direct dial ONCE.
  if (await _learnPinFromVerifiedOrigins({ assignment, target, transport, cause })) {
    let retried = null;
    try {
      retried = base
        ? await get({ baseUrl: base, query: `?${search.toString()}`, headers: directHeaders })
        : { ok: false, status: 0, body: null, code: 'directory_unavailable' };
    } catch {
      retried = { ok: false, status: 0, body: null, code: 'directory_transport_failed' };
    }
    const retriedPage = _pageFromDirectAnswer(retried);
    if (retriedPage.ok) return retriedPage;
    code = String(retriedPage.code || 'directory_transport_failed');
    cause = retriedPage.cause ? String(retriedPage.cause) : '';
  }
  if (!RELAY_FALLBACK_CODES.includes(code) || linked) return { ok: false, code, ...(cause ? { cause } : {}) };

  const verdict = await populationLink.callRelayed(populationLink.DIRECTORY_READ_OP, args, target, ANNOUNCEMENT_DEADLINE_MS);
  const answer = _readLinkValue(verdict);
  // A relay frame the hub refused BEFORE dispatch proves nothing ran: the direct dial's own refusal is
  // the honest answer.
  if (!answer.accepted) return { ok: false, code, ...(cause ? { cause } : {}) };
  const relayed = _pageFromOpAnswer(answer.value);
  return relayed.ok ? relayed : { ok: false, code: relayed.code, ...(relayed.cause ? { cause: relayed.cause } : {}) };
}

/**
 * ONE paged read of a coordinator's directory, over the SAME ladder the announcement climbs.
 * Pages are walked to the END with the cursor the target itself returned (each page bounded by the
 * existing page limits, the walk by `DIRECTORY_READ_MAX_PAGES`), and the result is the CLI's own
 * shape:
 *   `{status: 304, rows: [], etag}` when the caller's own tag is still current — nothing enumerated;
 *   `{status: 200, rows, etag}` with every row across every page otherwise;
 *   `{status: 0, rows: [], etag: '', code}` on a named refusal (no page was served).
 *
 * `targetId` defaults to the pinned primary — the only machine a directory read is addressed to.
 *
 * @returns {Promise<{status: number, rows: object[], etag: string, code?: string, truncated?: boolean}>}
 */
async function readDirectory({ targetId = '', ifNoneMatch = '', headers = {}, transport = null } = {}) {
  const configuration = currentConfiguration();
  if (!configuration.configured || !configuration.assignment) {
    return { status: 0, rows: [], etag: '', code: 'population_setup_required' };
  }
  const assignment = configuration.assignment;
  const target = String(targetId || assignment.coordinatorIds[0] || '');
  if (!target) return { status: 0, rows: [], etag: '', code: 'directory_unavailable' };
  const tag = parseIfNoneMatch(ifNoneMatch);
  const rows = [];
  let cursor = '';
  let etag = '';
  for (let page = 0; page < DIRECTORY_READ_MAX_PAGES; page += 1) {
    // The client's own tag travels on the FIRST page only: a later page is a different page and can
    // never be answered `304` by it.
    const args = { after: cursor, limit: DIRECTORY_PAGE_MAX, ifNoneMatch: page === 0 ? tag : '' };
    const answer = await _readPageOverLadder({ target, assignment, args, headers, transport });
    if (!answer.ok) return { status: 0, rows: [], etag: '', code: answer.code, ...(answer.cause ? { cause: answer.cause } : {}) };
    if (!etag) etag = answer.etag || '';
    if (answer.status === 304) return { status: 304, rows: [], etag: answer.etag || etag };
    rows.push(...answer.members);
    if (!answer.nextCursor) return { status: 200, rows, etag };
    cursor = answer.nextCursor;
  }
  // The walk hit its own page bound: what was read is reported, FLAGGED, and never presented as the
  // whole directory.
  return { status: 200, rows, etag, truncated: true };
}

module.exports = {
  DIRECTORY_PATH,
  DIRECTORY_MEMBER_PATH,
  POPULATION_PROTOCOL,
  MAX_JOIN_MEMBERS,
  MAX_JOIN_MEMBERS_UNCONFIGURED,
  MAX_MEMBER_URLS,
  MAX_URL_LENGTH,
  normalizeLanTlsBlock, // a manifest reader validates a peer pin with the same rule
  // The peer block's WIRE gate (self-record's rule + the store's Ed25519
  // check). Exported so the roster-sync read-back normalizes a learned row through the SAME rule.
  normalizePeerBlock: normalizePeerPinBlock,
  MAX_ID_LENGTH,
  MEMBER_BODY_LIMIT_BYTES,
  DIRECTORY_RESPONSE_LIMIT_BYTES,
  ANNOUNCEMENT_DEADLINE_MS,
  DIRECTORY_PAGE_DEFAULT,
  DIRECTORY_PAGE_MAX,
  DIRECTORY_PAGE_BYTE_LIMIT,
  MAX_IF_NONE_MATCH_LENGTH,
  MAX_ETAG_LENGTH,
  // The directory transport ladder's own budget and fallback set, exported so the
  // box half, the op lane and a test can never disagree about which refusals may be retried.
  RELAY_FALLBACK_CODES,
  DIRECTORY_READ_MAX_PAGES,
  BUSINESS_STATUS,
  statusForCode,
  businessError,
  isStrictId,
  parseIfNoneMatch,
  safeEtag,
  normalizeMember,
  normalizeMemberUrls,
  roleFor,
  directoryEtag,
  configure,
  _resetForTests,
  selfInstanceId,
  currentConfiguration,
  listRows,
  isPoolMember,
  isKnownEnabledPoolMember,
  ownSelfEntry,
  pinnedRootBase,
  buildJoinMembers,
  buildAnnouncement,
  directoryState,
  announceToPrimary,
  announceMembership,
  relayToStandby,
  ...poke.reexports, // pokeMembers + DIRECTORY_CHANGED_PATH + the three fan-out bounds, re-exported verbatim from lib/population-directory-poke.js
  requireReceiverRole,
  validateMemberUpsert,
  applyMemberUpsert,
  projectRow,
  localPage,
  fitPageToByteLimit,
  parseLimit,
  lookupMember,
  requestJson,
  // The paged read over the same ladder.
  readDirectory,
};

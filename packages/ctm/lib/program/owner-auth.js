'use strict';

// The owner-auth
// decision for the owner's grant card, in its OWN module because TWO callers must share ONE
// definition:
//
//   * the box-side program routes (lib/api/programs/parts/02-handle-post.js) — they DECIDE whether the
//     caller may read a card or approve/deny a grant;
//   * the HUB's session forwarder (lib/remote-session-forward.js) — it must MINT the
//     `x-ctm-owner-assert` header with the SAME predicate before it forwards a box-owned EM's
//     grant-card call.
//
// It moved out of 02-handle-post.js verbatim (the two accepted callers unchanged) so the forwarder
// does not have to require the whole program API. Two small leaf/JSON requires are added here (see
// the branches below): `lib/owner-policy.js` is the repo's ONE owner-session predicate and
// `lib/peer-identity.js` is the ONE owner-machine predicate — re-deriving either would let the two
// callers drift, which is the exact failure this module exists to prevent.
//
// The ORIGINAL branch (a) — any request carrying
// `Sec-Fetch-Site: same-origin` + `Sec-Fetch-Mode: cors|same-origin` — is GONE. A page load, the
// shared `ctm_token` cookie and a browser's fetch-metadata are NEVER proof of the owner: they are
// attacker-controlled request metadata, not a credential. What admits the desktop owner now is the
// EXISTING Microsoft owner-session verifier (`lib/owner-policy.js` `isVerifiedOwner`), on its
// supported HTTPS origin, with its cross-site checks preserved (see `_crossSiteOwnerRequest`).

const { isVerifiedOwner } = require('../owner-policy');
// adds the desktop credential's header name from the leaf lib/peer-sign.js — it is a signature
// component, so the leaf owns its spelling. (removed the `isOwnerMachine` import: branch (c)
// no longer narrows to an owner machine — see the branch docs below.)
const { OWNER_DEVICE_HEADER } = require('../peer-sign');

// The hub-minted header. A hub that has already proven the owner (its own ownerAuthOf) stamps the
// BINDING for this request here; the box admits `machine-pool` + this header as the owner only
// when the caller is PROVEN and the binding names this request's own grant + action. The header is the
// HUB's to write: the forwarder strips any inbound copy before it mints its own.
const OWNER_ASSERT_HEADER = 'x-ctm-owner-assert';

// The durable machine-id alias graph
// so a re-minted instance id does not silently un-pair a desktop browser (`_desktopRowAdmits`). A leaf
// (it requires only ./env-flags), so this SYNC predicate gains no store/db dependency at load; with no
// proof recorded every id canonicalizes to itself and the compare is plain equality.
const { canonicalMachineId } = require('../machine-identity-continuity');

// The page's HttpOnly desktop-browser owner
// credential. Branch (e) reads it from a LOOPBACK request; the hub's forwarder reads the same cookie and
// puts its value on the wire as OWNER_DEVICE_HEADER (a covered signature component), which branch (d)
// reads. One name, spelled here, used by both sides of the forward.
const OWNER_DEVICE_COOKIE = 'ctm_owner_device';

// EM decision 5: the DISTINCT refusal code the grant card keys on to render its fallback (leave the
// grant pending, name the two supported ways). Every owner-gate refusal on these routes carries it,
// so the card never has to guess which refusal is "you are not the owner here".
const OWNER_SESSION_REQUIRED = 'owner_session_required';

// EM decision 2: the desktop caller is the EXISTING owner session, and `lib/owner-request-integrity.js`
// is what the owner runtime enforces (its ALLOWED_FETCH_SITES). These routes are reached AFTER the
// runtime's own gate in production, so this is defence in depth — but it is the ONLY check an isolated
// caller (a test, or a future caller that skips the runtime) sees, so it must be here too.
const ALLOWED_FETCH_SITES = new Set(['same-origin', 'same-site', 'none']);

// The three owner grant rows (matching OWNER_ASSERTED_ROUTES in lib/remote-session-forward.js), as
// path predicates. The binding is derived from the PATH on both sides — the hub parses `req.url` and
// the box parses the very same `req.url` after the forward — so the two can never disagree.
const GRANT_CARD_RE = /^\/api\/programs\/grants\/([^/]+)\/card$/;
const GRANT_DECISION_RE = /^\/api\/programs\/grants\/([^/]+)\/(approve|deny)$/;
const GRANT_PENDING_PATH = '/api/programs/grants/pending';

/** The path of a request, with the query/fragment stripped (`/x?session=y` ⇒ `/x`) — '' for none. */
function ownerRequestPathname(req) {
  const raw = String((req && req.url) || '');
  const cut = raw.search(/[?#]/);
  return cut < 0 ? raw : raw.slice(0, cut);
}

/**
 * The `{action, gid}` an owner grant path names, or null when the path is not one. `gid` is '' for the
 * pending list (it names no single grant). The gid is left percent-ENCODED exactly as it appears in the
 * path, so the hub and the box compare the same bytes.
 */
function ownerGrantTargetFor(pathname) {
  const path = String(pathname == null ? '' : pathname);
  if (path === GRANT_PENDING_PATH) return { action: 'pending', gid: '' };
  let m = GRANT_CARD_RE.exec(path);
  if (m) return { action: 'card', gid: m[1] };
  m = GRANT_DECISION_RE.exec(path);
  if (m) return { action: m[2], gid: m[1] };
  return null;
}

/**
 * EM decision 4: the value that BINDS one forwarded owner request to the grant and action its path
 * names — `approve:g_1`, `deny:g_1`, `card:g_1`, or `pending`. '' for a path that is not an owner
 * grant route, which is how the two sides distinguish "must-match" from "no binding here" (the
 * owner-ask decide door keeps the plain client label). Both the hub's mint and the box's check call
 * THIS function, so the assertion the hub writes is exactly the one the box re-derives.
 */
function ownerAssertValueFor(method, pathname) {
  const target = ownerGrantTargetFor(pathname);
  if (!target) return '';
  return target.gid ? `${target.action}:${target.gid}` : target.action;
}

/**
 * EM decision 2: is this request cross-site, or from an origin other than the owner session's own
 * canonical origin? A present-but-unexpected `Sec-Fetch-Site`, or a present `Origin` that is not the
 * session's canonical origin, is a cross-site request — refused even with an otherwise valid session.
 */
function _crossSiteOwnerRequest(req, auth) {
  const headers = (req && req.headers) || {};
  const site = String(headers['sec-fetch-site'] == null ? '' : headers['sec-fetch-site']).trim().toLowerCase();
  if (site && !ALLOWED_FETCH_SITES.has(site)) return true;
  const origin = headers.origin;
  if (origin === undefined || origin === null) return false;
  const canonical = String((auth && auth.origin) || '').trim();
  return typeof origin !== 'string' || origin !== canonical;
}

function _refusal() {
  return { ok: false, code: OWNER_SESSION_REQUIRED };
}

// --- the desktop-browser owner credential (branches (d) and (e)) ---------------------------------
//
// . The credential is a HASHED row in
// `ctm_device_tokens` (`kind='desktop-browser'`) that names the instance the pairing was made through
// (`paired_via_instance_id`). It is admitted here only when BOTH the request's proof and the row's own
// sender agree:
//   (d) a PROVEN machine-pool forward whose signature covered `x-ctm-owner-device` — the row must be
// paired via the PROVEN signer, so a token paired through hub A is worthless at hub B
// (e) a LOOPBACK request carrying the `ctm_owner_device` cookie whose row was paired via THIS machine.
// Neither is a loopback-trust rule: without the cookie, or without the header, the refusal is
// exactly what it was. `resolveDesktopTokenLocal` (lib/desktop-pairing.js) refuses a non-desktop
// revoked or expired row; the value is compared again here so this route is safe independent of it.
//
// The store read is NOT done here. `ownerAuthOf` is a SYNC predicate with two callers, and a
// request path must not touch the main DB — so the desktop credential is resolved ASYNCHRONOUSLY before
// the gate runs (`lib/desktop-owner-priming.js#primeOwnerDeviceRow`) and attached as
// `req.ctmOwnerDevice = { row, credential, source }`; branches (d)/(e) read ONLY that attachment. This
// module therefore keeps the require shape its header documents: no store, no db module, at load.

/**
 * The desktop-browser row the RESOLVER attached to THIS request, or null. `_credential` is the
 * exact value the branch read from the request (the covered header, or the loopback cookie) — the
 * attachment is honoured ONLY when it names that same value, so a stale or foreign attachment can never
 * widen authority. A miss is a miss: this returns null and the caller refuses.
 */
function _attachedDesktopRow(req, credential) {
  const attached = req && req.ctmOwnerDevice;
  if (!attached || !attached.row) return null;
  if (String(attached.credential || '') !== String(credential || '')) return null;
  return attached.row;
}

/**
 * Does the row admit a caller whose proof named `selfId`? All four conditions are re-checked
 * here (kind, revocation, expiry, sender) even though the store already refuses the first three, so the
 * gate cannot be widened by a future store change.
 *
 * The sender check is ALIAS-AWARE. The row admits when `paired_via_instance_id` is this
 * machine's CURRENT id, or a PROVEN prior id of the SAME machine (`canonical(...)` equal). A re-mint
 * therefore keeps browsers paired on the same machine, while a row paired via ANOTHER machine — or via
 * an id no proof names — is still refused: `canonical` is identity, not a guess. The column is never
 * rewritten (the ownership manifest forbids the restamp). `canonical` is injectable so a focused test
 * can pin the compare without a graph.
 */
function _desktopRowAdmits(row, selfId, { canonical = canonicalMachineId } = {}) {
  if (!row) return false;
  if (String(row.kind || '') !== 'desktop-browser') return false;
  if (row.revoked_at) return false;
  if (row.expires_at && Number(row.expires_at) <= Date.now()) return false;
  const expected = String(selfId || '').trim();
  if (!expected) return false;
  const paired = String(row.paired_via_instance_id || '');
  if (paired === expected) return true;
  return canonical(paired) === canonical(expected);
}

/** The `ctm_owner_device` cookie's value from a request's `Cookie` header, or '' — decoded, first match. */
function ownerDeviceCookieValue(req) {
  const raw = String((req && req.headers && req.headers.cookie) || '');
  if (!raw) return '';
  for (const part of raw.split(';')) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    if (part.slice(0, eq).trim() !== OWNER_DEVICE_COOKIE) continue;
    const value = part.slice(eq + 1).trim();
    try {
      return decodeURIComponent(value);
    } catch {
      return value; // REPORT: an un-decodable cookie is used verbatim — the store then refuses it
    }
  }
  return '';
}

/** This machine's own instance id (branch (e)'s `paired_via` target), or '' — config only, never a DB read. */
function _selfInstanceId() {
  try {
    const pairing = require('../desktop-pairing');
    return pairing && typeof pairing.selfInstanceId === 'function' ? String(pairing.selfInstanceId() || '').trim() : '';
  } catch {
    return ''; // REPORT: an unreadable identity names nothing ⇒ branch (e) refuses
  }
}

/**
 * Who may read the owner's grant card, list pending grants and approve/deny a grant.
 *
 * Three accepted callers, in order:
 *   (a) DESKTOP — the EXISTING Microsoft owner session (`lib/owner-policy.js` `isVerifiedOwner`):
 *       `source === 'microsoft-owner-session'`, `principal.kind === 'owner'`, a live owner-session id
 *       and generation, non-loopback. A cross-site request (or one from another origin) is refused even
 * with a valid session. An EXPIRED or WRONG-OWNER session fails `isVerifiedOwner` (the runtime
 * resolves the session against the store first) and so is refused here too.
 * (b) PHONE — the non-loopback DEVICE credential: the phone's
 * own live device credential is the proof — a token the auth wall resolved as
 * `source === 'device-token'`, authenticated and non-loopback (its expiry and scopes checked
 *       there), so `stepUpFresh` is no longer
 *       required or read here; a signed-in phone answers with one tap.
 * (c) HUB FORWARD — a `machine-pool` caller whose identity came from its Ed25519 signature
 * (`auth.proven === true`) and which carries an `x-ctm-owner-assert` that names this request's
 * own grant + action. ANY proven pool member may vouch — a proven
 * signer is a pool member by construction — so the owner-machine narrowing is gone. A loopback
 * curl, a lane bearer, an unauthenticated request and an UNSIGNED pool bearer still gain
 * nothing (the last is the `peerOwner` row's own refusal, re-checked here so this route is safe
 * independent of the auth wall), and a mismatched grant or action binding is refused.
 * (d) DESKTOP FORWARD — a PROVEN `machine-pool` caller whose signature covered
 * `x-ctm-owner-device`, carrying a live `kind='desktop-browser'` row paired via the PROVEN
 * signer's own instance id. The proof covers the header, so an unsigned or uncovered copy is
 * refused before this branch is reached (a `proven` principal implies the covered component).
 * (e) DESKTOP LOCAL — a LOOPBACK request carrying the `ctm_owner_device` cookie whose row
 * was paired via THIS machine. The cookie is the credential, never the loopback address: without
 * it, a loopback request is refused exactly as it was.
 *
 * Every other caller is refused with `code: 'owner_session_required'` — the distinct code the fallback
 * card keys on (EM decision 5). Branches (d) and (e) name their own `source` so a log or audit can tell
 * a desktop forward from a desktop-local click.
 */
function ownerAuthOf(req) {
  const auth = req && req.ctmAuth;

  // (a) DESKTOP: the existing owner-session verifier, on its own origin. NOTE: branch (a) of the
  // original predicate — `Sec-Fetch-Site: same-origin` — is deliberately absent; see the header.
  // The approver hub is THIS machine's own instance id.
  if (isVerifiedOwner(auth) && !_crossSiteOwnerRequest(req, auth)) {
    return { ok: true, client: 'owner-session', approverHub: _selfInstanceId() };
  }

  // (b) PHONE: the non-loopback device credential.
  if (auth && auth.authenticated === true && auth.isLoopback !== true && auth.source === 'device-token') {
    return { ok: true, client: 'device', approverHub: _selfInstanceId() };
  }

  // (c) HUB FORWARD: a PROVEN pool caller bound to this request's own grant + action.
  // the proven signer is a pool member by construction
  // (lib/auth-context.js `verifyPeerRequest` sets `proven`/`provenInstanceId` only after an
  //     Ed25519 verification), so ANY proven member may vouch — the hub-browser/owner-machine
  //     narrowing is gone. The
  //     grant+action binding below is what stops a member hub replaying the assertion onto another
  //     grant or action.
  const headers = (req && req.headers) || {};
  const asserted = String(headers[OWNER_ASSERT_HEADER] || '').trim();
  // narrow: kept a literal — only the POOL PEER leg (`auth.source === 'machine-pool'`) may present
  // the hub's assertion, and even then only when it is PROVEN.
  if (asserted && auth && auth.authenticated === true && auth.isLoopback !== true && auth.source === 'machine-pool') {
    if (auth.proven !== true) return _refusal();
    const provenId = String(auth.provenInstanceId || '');
    const binding = ownerAssertValueFor(req && req.method, ownerRequestPathname(req));
    if (binding && asserted !== binding) return _refusal();
    return { ok: true, client: `hub:${provenId}`, approverHub: provenId };
  }

  // (d) DESKTOP FORWARD — the credential rode the signed peer forward. Requires the
  // SAME proof branch (c) requires (proven machine-pool, non-loopback) plus the header, and admits
  // only a row paired via the PROVEN signer's instance id — a token paired through hub A is
  // worthless when replayed through hub B.
  const deviceHeader = String(headers[OWNER_DEVICE_HEADER] || '').trim();
  // narrow: kept a literal — only the POOL PEER leg may present the hub's desktop credential, and
  // even then only when it is PROVEN and the row was paired via that proven signer (branch (c)).
  if (deviceHeader && auth && auth.authenticated === true && auth.isLoopback !== true && auth.source === 'machine-pool') {
    if (auth.proven !== true) return _refusal();
    const provenId = String(auth.provenInstanceId || '').trim();
    const row = _attachedDesktopRow(req, deviceHeader);
    if (!_desktopRowAdmits(row, provenId)) return _refusal();
    return { ok: true, client: `desktop:${row.id}@${provenId}`, source: 'desktop-forward', approverHub: provenId };
  }

  // (e) DESKTOP LOCAL — the page runs on THIS machine and presents its HttpOnly cookie.
  // Loopback alone is still worth nothing; only a row paired via THIS machine admits, and the
  // cookie — not the loopback address — is the credential. the approver hub is this machine.
  const deviceCookie = ownerDeviceCookieValue(req);
  if (deviceCookie && auth && auth.authenticated === true && auth.isLoopback === true) {
    const self = _selfInstanceId();
    const row = _attachedDesktopRow(req, deviceCookie);
    if (!_desktopRowAdmits(row, self)) return _refusal();
    return { ok: true, client: `desktop:${row.id}`, source: 'desktop-local', approverHub: self };
  }

  return _refusal();
}

module.exports = {
  OWNER_ASSERT_HEADER,
  OWNER_DEVICE_HEADER,
  OWNER_SESSION_REQUIRED,
  ownerAuthOf,
  ownerRequestPathname,
  ownerGrantTargetFor,
  ownerAssertValueFor,
  // The cookie reader (exported for the hub's forwarder and for a focused probe).
  ownerDeviceCookieValue,
  // The alias-aware sender check, exported for a focused unit matrix (tests only).
  _desktopRowAdmits,
};

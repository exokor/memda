'use strict';

// The hub-side BYTE-FAITHFUL session request forwarder.
//
// The hub forwards only `POST /api/sessions/:id/(park|revive|pin|wake)` today
// (lib/remote-machine-catalog.js's forwardLifecycleRequest). The image-draft family reaches the
// hub's own handler, and for a MIRROR session that handler can never succeed: the hub does not hold
// the session in its map, so lib/terminal-draft-owner.js throws a 503
// CTM_OWNERSHIP_UNAVAILABLE that the browser uploader retries forever (public/js/ctm-uploader.js
// treats 503 as retryable). This module is the seam that lets that family be answered by the BOX
// that owns the session — the bytes must land on the PTY host, because the CLI opens the delivered
// draft path on its own filesystem ("Where the bytes must live").
//
// It is deliberately NOT a general reverse proxy. Three dispatch lines use it today: the image-draft
// line in api-prompts.js, the phone attachment-upload line in the same file,
// and the three terminal-history reads in
// lib/api/sessions.js (through `serveMirrorOrLocal` below):
//
//   Ownership is decided ONCE, by `catalog.getMirrorSessionMachine` — local sessions Map
//        first (the relay-hijack fix), then the forwarded creates, the live catalog and
//        the sync mirror. A local id, or an id no registered machine claims, MISSES and the caller
//        runs its local handler with the request stream untouched (byte-identical local path).
//   A mirror id never reaches the hub's draft owner: this module either proxies it or refuses
//        with the same 503 `machine_unreachable` body forwardLifecycleRequest uses.
//   The forwarded set is a CLOSED list (FORWARDED_SESSION_ROUTES); every member has a
//        matching `peerControl` row on the box. A prefix-forward would 403 on every route
//        nobody flagged (lib/auth-rules.js pins the peer allowlist EXACTLY).
//   The outbound allowlist + stripped query, the unbounded stream, the honest status, the
//        30 s headers deadline and the no-retry rule moved VERBATIM into lib/peer-stream-forward.js
//        — read that module's header
//        for the rules; this file is its first caller via `streamForward` and owns only the routing
//        decision and the session refusal body. Its observable behavior is unchanged.
//
// Dependency note: this module must NOT require lib/hosted-sync-worker.js (dependency-cycle lint —
// see lib/remote-machine-proxy.js:30-33). The three requires below are leaves on the way in:
// lib/peer-stream-forward.js is a builtin-only LEAF, lib/remote-machine-catalog.js is a dependency
// SINK and lib/remote-machine-create.js loads its own heavy peers lazily inside `_productionDeps()`.

const catalogDefault = require('./remote-machine-catalog');
const { buildPeerControlHeaders: buildPeerControlHeadersDefault } = require('./remote-machine-create');
// Every machine NAME a
// refusal prints is the ONE label policy — never `|| machineInstanceId` (the id stays in the payload's
// `machine` field).
const { ownerNameOf } = require('./machine-owner-label');
// The owner-auth
// predicate is SHARED with the box-side program routes (lib/api/programs/parts/02-handle-post.js) —
// the hub mints `x-ctm-owner-assert` with exactly the predicate the box then re-evaluates.
// lib/program/owner-auth.js keeps this module's dependency shape (its own requires are the two leaf
// owner predicates: lib/owner-policy.js and lib/peer-identity.js).
const {
  ownerAuthOf: ownerAuthOfDefault, OWNER_ASSERT_HEADER, OWNER_DEVICE_HEADER, ownerRequestPathname,
  ownerAssertValueFor, ownerDeviceCookieValue,
} = require('./program/owner-auth');
const { Readable } = require('node:stream');
const {
  streamForward,
  buildTargetUrl,
  FORWARD_DEADLINE_MS,
  STRIPPED_QUERY_PARAMS,
  SESSION_REQUEST_HEADERS,
  SESSION_RESPONSE_HEADERS,
} = require('./peer-stream-forward');
// The mirror dial's default transport is `meshFetch` — the global `fetch` with no
// active env proxy (today's behaviour), `directFetch` once one is, so a box dial is never hairpinned.
const { meshFetch } = require('@memda/shared/network/egress-proxy');

/**
 * The fallback transport
 * an unconfigured hub dials SIGNS a pool-bearer dial at the shared signing seam (lib/peer-sign.js
 * `signPeerDialInit`), so a hub that never ran `configure` still sends a provable identity instead of
 * an unsigned pool bearer. It is additive: a dial with no peer credential, one already signed (the
 * owner-asserted forwards are signed at header-build time), or one whose body is a stream comes back
 * byte-for-byte as `meshFetch` would send it. Required lazily so this module stays free of the
 * peer-sign leaf at load time.
 *
 * @param {string} url
 * @param {object} [init]
 */
function signedMeshFetch(url, init) {
  return meshFetch(url, require('./peer-sign').signPeerDialInit(url, init));
}

// The transport is chosen at
// the COMPOSITION ROOT, not here. A box's row may publish a self-signed LAN https url (its
// `lanTls`), which the plain global `fetch` can never dial — DEPTH_ZERO_SELF_SIGNED_CERT — so every
// box session history read answered 503 `machine_unreachable` while typing still worked. The
// hub therefore configures the row-PINNED fetch (lib/peer-transport.js `createRowPinnedFetch`) here
// once; `deps.fetchImpl` still wins for a caller (and a test) that injects its own, and until
// `configure` runs the behaviour is byte-for-byte today's `meshFetch`.
let _configuredFetchImpl = null;

/**
 * Install THIS process's production mirror-dial transport. `fetchImpl` is the row-pinned fetch
 * the hub composes at boot (server/init + lib/api/sessions/init/01.js); it is read at DIAL time, so
 * a configuration done after this module is required still takes effect. Passing a non-function (or
 * omitting the key) clears it, restoring the `meshFetch` default — the seam a test restores with.
 *
 * @param {{fetchImpl?: Function|null}} [deps]
 * @returns {object} this module's exports, for call-site chaining
 */
function configure({ fetchImpl = null } = {}) {
  _configuredFetchImpl = typeof fetchImpl === 'function' ? fetchImpl : null;
  return module.exports;
}

/** The production transport — the configured pinned fetch, else the signed egress-aware `meshFetch`. */
function _defaultFetchImpl() {
  return _configuredFetchImpl || signedMeshFetch;
}

// The closed forwarded set — TWENTY-EIGHT members. Each entry is [METHOD, RegExp on pathname]. The
// first ten mirror the image-draft peer-control routes on the box (lib/auth-rules.js:164-179)
// exactly; the next entry adds the
// eleventh, `POST /api/sessions/<id>/image-refs` (image-ref recording, session-scoped so it can be
// forwarded); the next three are the box-owned terminal-history reads — the SINGULAR
// `/api/session/<id>/(history-window|scrollback|painted-rows)` GETs
// whose matching
// `peerControl` row is lib/auth-rules.js's single anchor regex; the fourteenth is the canonical
// conversation read for a BOX-OWNED session — the SINGULAR `/api/session/messages` GET, whose session
// id rides the `?id=` query (see the member's own comment below); the last three are the box-owned
// child-transcript routes — the native/worker review GETs and the native clear cutoff
// whose
// `peerControl` rows are lib/auth-rules.js:181/187/485; the nineteenth is the session image store
// `POST /api/sessions/<id>/images`,
// the route the Queue panel copies a pasted screenshot to the session's OWNER through, whose
// paired `peerControl` row is lib/auth-rules.js's image-drafts neighbour; the twentieth and
// twenty-first are the session image SERVE — `GET|HEAD /api/sessions/<id>/images/<name>`,
// the URL a box session's
// conversation thumbnails name and the hub streams from the owning box. HEAD is its own member because
// the method match is exact. The twenty-eighth is the phone prompt-history
// read — the `?id=` sibling
// of the Conv read above, inserted beside it, so the ordinals listed here for the members AFTER the
// fourteenth shift by one. The
// pairing meta-test is tests/peer-control-auth.test.js → `forwarded-route pairing: every
// FORWARDED_SESSION_ROUTES member resolves to a peerControl HTTP rule with the same method`: it
// iterates this set and fails when a member here has no flagged row on the box. A member added here
// without that flag turns the hub's honest 503 into the box's 403 insufficient_scope — the
// failure class the pairing test exists to prevent.
const FORWARDED_SESSION_ROUTES = Object.freeze([
  ['GET', /^\/api\/sessions\/[^/]+\/image-drafts$/],
  ['GET', /^\/api\/sessions\/[^/]+\/image-drafts\/[^/]+\/content$/],
  ['POST', /^\/api\/sessions\/[^/]+\/image-drafts$/],
  ['PUT', /^\/api\/sessions\/[^/]+\/image-drafts\/[^/]+$/],
  ['DELETE', /^\/api\/sessions\/[^/]+\/image-drafts$/],
  ['DELETE', /^\/api\/sessions\/[^/]+\/image-drafts\/[^/]+$/],
  ['POST', /^\/api\/sessions\/[^/]+\/image-drafts\/[^/]+\/delivery$/],
  ['POST', /^\/api\/sessions\/[^/]+\/image-drafts\/[^/]+\/freeze$/],
  ['POST', /^\/api\/sessions\/[^/]+\/image-drafts\/[^/]+\/submit$/],
  ['POST', /^\/api\/sessions\/[^/]+\/image-drafts\/[^/]+\/retry$/],
  // Image-ref RECORDING is session-scoped so it can be forwarded too —
  // the draft it resolves lives on the box that owns a MIRROR session, and the hub's local resolver
  // cannot see it (it answered CTM_SESSION_IMAGE_REF_UNRESOLVED until this row existed). The singular
  // `/api/session/image-refs` path is REMOVED, not aliased, and lib/auth-rules.js carries the paired
  // peerControl row.
  ['POST', /^\/api\/sessions\/[^/]+\/image-refs$/],
  // The box's terminal-history reads — SINGULAR `/api/session/`, not `/api/sessions/`.
  ['GET', /^\/api\/session\/[^/]+\/history-window$/],
  ['GET', /^\/api\/session\/[^/]+\/scrollback$/],
  ['GET', /^\/api\/session\/[^/]+\/painted-rows$/],
  // The
  // CANONICAL conversation read — the one the Conv view polls. It was local-only, so a box-owned
  // session's Conv showed nothing on the hub for EVERY agent (Claude and Codex included, not just
  // dsh): the hub holds no session row for a mirror id, so its own reader answered empty. There is
  // ONE generic forward — no dsh-only route and no hub mirror file. The session id is the `?id=`
  // QUERY parameter here (server.js's apiSessionMessages reads `url.searchParams.get('id')`), so the
  // dispatch line in lib/api/sessions.js passes that value as serveMirrorOrLocal's encodedSessionId.
  // The pathname is fixed, which is all this predicate needs; the check is purely lexical.
  ['GET', /^\/api\/session\/messages$/],
  // The
  // phone's prompt-history read for the session it is looking at — the SIBLING of the Conv read above
  // and the same shape: the session id is the `?id=` QUERY value (public/m/private-history-skill-
  // actions.js), so the dispatch line in lib/api/sessions/parts/02-functions.js passes
  // `url.searchParams.get('id')` as serveMirrorOrLocal's encodedSessionId and the pathname is FIXED
  // The check is purely lexical. Before this member the hub answered from its own empty reader for a
  // BOX-owned session, so the phone's History showed nothing. lib/auth-rules.js carries the
  // paired `peerControl` read row.
  ['GET', /^\/api\/session\/prompts$/],
  // The child-transcript reads and the clear cutoff are box-owned — the transcript and the native
  // runtime live on the box; the hub has no row for a mirror id.
  ['GET', /^\/api\/sessions\/[^/]+\/native-subagents\/[^/]+\/messages$/],
  ['GET', /^\/api\/sessions\/[^/]+\/worker-transcript\/messages$/],
  ['POST', /^\/api\/sessions\/[^/]+\/native-subagents\/clear$/],
  // The
  // session image STORE. The bytes must end up on the machine that RUNS the session — the hub's own
  // copy is useless there, because a path is opened on the box's filesystem. Session-scoped so the
  // owning box answers; lib/auth-rules.js carries the paired peerControl row.
  ['POST', /^\/api\/sessions\/[^/]+\/images$/],
  // The one-trip remote Queue send.
  // Only the machine that runs the session holds its PTY and its image store, so it answers.
  ['POST', /^\/api\/sessions\/[^/]+\/queue-send$/],
  // The session image
  // SERVE (the GET sibling of the store above). A box session's conversation carries
  // `image_refs[].url = /api/sessions/<id>/images/<name>`; the browser fetches it from the HUB origin,
  // so the hub must stream it from the owning box — the bytes exist only there. Registered for
  // BOTH GET and HEAD: the client probe sends HEAD, and neither lib/auth-rules.js nor lib/api-router.js
  // aliases HEAD to GET (both match methods exactly), so a HEAD-only omission
  // would send a mirror probe to the hub's local handler and 404. lib/auth-rules.js carries the paired
  // peerControl read rows.
  ['GET', /^\/api\/sessions\/[^/]+\/images\/[^/]+$/],
  ['HEAD', /^\/api\/sessions\/[^/]+\/images\/[^/]+$/],
  // The phone's
  // attachment upload for a session the phone is looking at. Like the Conv read above, the session id
  // rides a QUERY parameter (`session_id`, the phone's own name for it — the pathname is FIXED, which
  // is all this predicate needs), so `api-prompts.js`'s dispatch passes `url.searchParams.get(...)` as
  // serveMirrorOrLocal's encodedSessionId. A BOX-owned session's bytes must be written on the box that
  // runs the agent, because the returned absolute path is opened there; the box answers the same
  // route locally because the id is local to IT. lib/auth-rules.js carries the paired `peerControl`
  // upload row.
  ['POST', /^\/api\/mobile\/attachments\/upload$/],
  // The owner's GitHub account SELECTOR for ONE
  // session. A MIRROR session's canonical `ctm_sessions` row (and therefore its selector setting)
  // lives on the BOX that runs it, so the hub must forward the byte-identical request instead of
  // writing a hub-local setting for a session it does not own — and it must forward it even when the
  // box is down or this hub holds no peer credential, in which case `_refuse`'s honest 503 is the
  // answer and NOTHING is written locally. lib/auth-rules.js carries the paired `peerControl` row
  // (admin + CSRF + remote step-up for a human); the row is deliberately NOT reach-tagged, so a
  // shared reach link can neither read nor write a session's account selection.
  ['POST', /^\/api\/sessions\/[^/]+\/github-account$/],
  // The owner's
  // GRANT CARD for an EM session that runs on a BOX. The card's pending list, its single-use nonce
  // read and its approve/deny decision all belong to the DB that holds the pending grant — the box.
  // The session id rides the `session` QUERY parameter (the client's own name for it,
  // public/js/core/grant-card.js), so the dispatch lines in lib/api/programs/init/01.js pass
  // `url.searchParams.get('session')` and the pathnames are FIXED. lib/auth-rules.js carries the
  // paired `peerControl` rows; the hub additionally mints `x-ctm-owner-assert` on these three (see
  // OWNER_ASSERTED_ROUTES below).
  ['GET', /^\/api\/programs\/grants\/pending$/],
  ['GET', /^\/api\/programs\/grants\/[^/]+\/card$/],
  // The two decisions are TWO members, not one `(?:approve|deny)` alternation, matching this table's
  // existing spelling (`history-window` / `scrollback` / `painted-rows` are three members too):
  // tests/reach-rule-coverage.test.js derives a concrete sample pathname from each member's regex
  // SOURCE by textual substitution, so an alternation group samples as the literal
  // `(?:approve|deny)` — a pathname no row matches. The box still answers both verbs from ONE auth
  // row (lib/auth-rules.js), exactly as it does for the consume|revoke pair, and OWNER_ASSERTED_ROUTES
  // below keeps the single alternation pattern: it is read by this file only.
  ['POST', /^\/api\/programs\/grants\/[^/]+\/approve$/],
  ['POST', /^\/api\/programs\/grants\/[^/]+\/deny$/],
]);

// The three routes above on which the hub speaks FOR the owner. They are a subset of
// FORWARDED_SESSION_ROUTES, kept as their own table because the owner assertion is minted for exactly
// these — never for an unrelated forwarded route a future box may serve.
const OWNER_ASSERTED_ROUTES = Object.freeze([
  ['GET', /^\/api\/programs\/grants\/pending$/],
  ['GET', /^\/api\/programs\/grants\/[^/]+\/card$/],
  ['POST', /^\/api\/programs\/grants\/[^/]+\/(?:approve|deny)$/],
]);

function _string(value, max = 200) {
  return String(value == null ? '' : value).trim().slice(0, max);
}

/**
 * The machine NAME a refusal sentence prints — the registry label the
 * caller passed, else the id resolved through the ONE policy, and `another machine` when nothing names
 * it. Never the raw instance id (that stays in the payload's `machine` field).
 */
function _refusalLabel(machineName, mirror) {
  return ownerNameOf({
    machineName: _string(machineName, 200),
    instanceId: _string(mirror && mirror.machineInstanceId, 160),
  });
}

// The CLOSED set of routes allowed
// to read the `?machine=` owner hint — the two session image READS only. It is a subset of
// FORWARDED_SESSION_ROUTES (asserted in tests/session-owner-hint.test.js), frozen, and no other route
// ever reads the hint: the seventeen catalog-only rows include mutations (image-drafts submit,
// github-account) whose owner choice needs its own design.
const OWNER_HINT_ROUTES = Object.freeze([
  ['GET', /^\/api\/sessions\/[^/]+\/images\/[^/]+$/],
  ['HEAD', /^\/api\/sessions\/[^/]+\/images\/[^/]+$/],
]);

/** As a predicate: may (method, pathname) read the `?machine=` owner hint? Purely lexical. */
function isOwnerHintRoute(method, pathname) {
  const verb = _string(method, 12).toUpperCase();
  const target = String(pathname == null ? '' : pathname);
  if (!verb || !target) return false;
  return OWNER_HINT_ROUTES.some(([routeMethod, pattern]) => routeMethod === verb && pattern.test(target));
}

/**
 * This process's own minted instance id, or '' — the same lazy, non-fatal read
 * lib/remote-machine-proxy.js's `_localInstanceId` performs (`deps.localInstanceId` overrides it for
 * tests). A hint equal to this id is never a destination, so the box serving its own browser
 * answers locally.
 */
function _localInstanceId(deps) {
  if (typeof deps.localInstanceId === 'string') return _string(deps.localInstanceId, 160);
  try {
    const identity = require('./instance-identity-access').getInstanceIdentity({ required: false });
    return _string(identity && identity.instanceId, 160);
  } catch {
    return ''; /* expected: identity not minted yet — an unknown local id never matches a box row */
  }
}

/**
 * The ONE owner resolution, in this
 * order.
 *   (a) the live catalog (`catalog.getMirrorSessionMachine`) — a hit wins, exactly as today;
 *   (b) only on a miss, only for a route in OWNER_HINT_ROUTES, a non-empty `machine` query that is NOT
 *       this process's own instance id AND for which `catalog.machineRowForMirror` returns a registry row
 *       → `{ machineInstanceId: hint, machineName: row.displayName, source: 'owner_hint' }`. This is what
 *       repairs a CLOSED box session: it has left the box's live list, so the catalog cannot answer, but
 *       the URL the box stamped names the owner;
 *   (c) otherwise null — the caller runs its local handler with the request stream untouched.
 *
 * The hint is an ID resolved through the registry, never a URL taken from the request — an unknown
 * or foreign id resolves to null (local 404), never to a dial.
 *
 * @returns {{machineInstanceId: string, machineName: string, source: string}|null}
 */
function resolveSessionOwner(req, url, sessionId, deps = {}) {
  const d = deps || {};
  const catalog = d.catalog || catalogDefault;
  const mirror = typeof catalog.getMirrorSessionMachine === 'function'
    ? catalog.getMirrorSessionMachine(sessionId, d)
    : null;
  if (mirror && mirror.machineInstanceId) return { ...mirror, source: 'catalog' };
  if (!isOwnerHintRoute(req && req.method, url && url.pathname)) return null;
  const hint = _string(url && url.searchParams ? url.searchParams.get('machine') : '', 160);
  if (!hint || hint === _localInstanceId(d)) return null;
  if (typeof catalog.machineRowForMirror !== 'function') return null;
  const row = catalog.machineRowForMirror({ machineInstanceId: hint }, d);
  if (!row) return null;
  return { machineInstanceId: hint, machineName: _string(row.displayName, 200), source: 'owner_hint' };
}

/** As a predicate: is (method, pathname) one of the forwarded routes? Purely lexical. */
function isForwardedSessionRoute(method, pathname) {
  const verb = _string(method, 12).toUpperCase();
  const target = String(pathname == null ? '' : pathname);
  if (!verb || !target) return false;
  return FORWARDED_SESSION_ROUTES.some(([routeMethod, pattern]) => routeMethod === verb && pattern.test(target));
}

/** Is (method, pathname) one of the three routes the hub asserts the owner on? */
function isOwnerAssertedRoute(method, pathname) {
  const verb = _string(method, 12).toUpperCase();
  const target = String(pathname == null ? '' : pathname);
  if (!verb || !target) return false;
  return OWNER_ASSERTED_ROUTES.some(([routeMethod, pattern]) => routeMethod === verb && pattern.test(target));
}

/**
 * The `x-ctm-owner-assert` value this hub sends to the box for `(method, pathname)`,
 * or `''` when it must send none.
 *
 * Two rules, in this order:
 *   1. STRIP — any inbound copy of the header is deleted from the request before anything reads it. The
 *      outbound header set is built from the peer credential plus the session allowlist (which never
 *      names this header), so a client could not otherwise smuggle one through; the delete makes the
 *      guarantee explicit and keeps it true if that allowlist ever grows.
 *   2. MINT — only when THIS hub's own `ownerAuthOf(req)` passes (the same predicate the box
 *      re-evaluates, injected as `deps.ownerAuthOf` for tests). A loopback curl, a lane bearer, a phone
 *      device token, an unrelated peer or an unauthenticated request therefore mints nothing.
 *
 * On an owner-asserted route an
 * EMPTY mint is not forwarded — the HUB refuses it (403 `owner_session_required`, `answeredBy:'hub'`)
 * at the call site below, so the refusal no longer depends on the box's version. (Before this
 * comment said the box refused it; now the hub does, and the box never sees the request.)
 *
 * A route outside OWNER_ASSERTED_ROUTES is never touched at all — not even stripped.
 */
/**
 * Attach this hub's own desktop row (branch (e)) before the mint. Never throws: a primer fault is
 * reported and the mint then refuses exactly as it did without priming (the box still sees the cookie
 * value as the covered device header, branch (d)).
 */
async function _primeHubOwnerDevice(req, deps) {
  try {
    const prime = typeof deps.primeOwnerDeviceRow === 'function'
      ? deps.primeOwnerDeviceRow
      : require('./desktop-owner-priming').primeOwnerDeviceRow;
    await prime(req, { ...deps, isOwnerAssertedRoute });
  } catch (error) {
    console.warn('[remote-session-forward] hub owner-device priming failed:', (error && error.message) || error); // REPORT: the mint refuses as before
  }
}

function _ownerAssertValueFor(req, url, deps) {
  if (!isOwnerAssertedRoute(req && req.method, url && url.pathname)) return '';
  return mintOwnerAssertValue(req, deps);
}

/**
 * The two rules ABOVE, on their
 * own, with no route predicate — the value a hub stamps into `x-ctm-owner-assert` for one forwarded
 * request. Exported so lib/owner-asks-decide.js mints the assertion with the SAME rule instead of a
 * second copy of it (the strip is what makes the header the HUB's to write; the `ownerAuthOf` check
 * is what keeps an unauthenticated request from speaking for the owner).
 *
 * `_ownerAssertValueFor` above is this rule behind its route predicate, so a route outside
 * OWNER_ASSERTED_ROUTES is still never touched — not even stripped.
 *
 * @returns {string} the minted value, or '' when this request does not pass `ownerAuthOf`
 */
function mintOwnerAssertValue(req, deps = {}) {
  const headers = (req && req.headers) || null;
  if (headers) delete headers[OWNER_ASSERT_HEADER]; // 1. strip
  const ownerAuthOf = typeof deps.ownerAuthOf === 'function' ? deps.ownerAuthOf : ownerAuthOfDefault;
  const auth = ownerAuthOf(req); // 2. mint
  if (!(auth && auth.ok === true)) return '';
  // On an owner GRANT row the value BINDS the assertion to the grant and
  // action this request's own path names (`approve:g_1`), so the box can check it against the path it
  // received. The box re-derives the same value with the same function (`ownerAssertValueFor`). A
  // non-grant owner route (the owner-ask decide door) keeps the plain client label — unchanged.
  const binding = _string(ownerAssertValueFor(req && req.method, ownerRequestPathname(req)), 120);
  return binding || _string(auth.client, 120);
}

// An owner row's body is the card's single-use nonce — a few dozen bytes of JSON. The
// cap is generous (64 KiB) but finite: signing an unbounded request would let a caller make the hub
// buffer arbitrary bytes before any box sees them.
const OWNER_FORWARD_BODY_MAX_BYTES = 64 * 1024;

/**
 * Read a body-carrying owner request into memory so the hub can sign the digest of the bytes it will
 * actually send. Never throws. A read error or an over-cap body is a refusal (`read.code`), never an
 * unsigned forward.
 *
 * @returns {Promise<{ok: true, buffer: Buffer}|{ok: false, code: string}>}
 */
function _readOwnerRequestBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    let size = 0;
    let settled = false;
    const finish = (value) => { if (!settled) { settled = true; resolve(value); } };
    req.on('error', () => finish({ ok: false, code: 'request_body_unreadable' }));
    req.on('data', (chunk) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += buf.length;
      if (size > OWNER_FORWARD_BODY_MAX_BYTES) { finish({ ok: false, code: 'request_body_too_large' }); return; }
      chunks.push(buf);
    });
    req.on('end', () => finish({ ok: true, buffer: Buffer.concat(chunks) }));
  });
}

/**
 * The stand-in handed to `streamForward` after `_readOwnerRequestBody` consumed the real request: same
 * method/url/headers, the buffered bytes as its body. `complete = true` is load-bearing —
 * `streamForward` aborts a forward when the request emits `close` while `!req.complete`, and this
 * stream's own 'close' (after 'end') must not be read as a client that went away.
 */
function _bufferedRequestBody(req, buffer) {
  const stream = Readable.from([buffer]);
  stream.method = req.method;
  stream.url = req.url;
  stream.headers = req.headers;
  stream.complete = true;
  return stream;
}

/**
 * As a SYNCHRONOUS predicate for the dispatch line: is this a forwarded route for a MIRROR id?
 * The caller uses it to keep the local path byte-identical — a local id calls its handler in the same
 * tick, so the handler's body listeners attach before any `aborted`/`data` event can be missed.
 *
 * The owner comes from `resolveSessionOwner`,
 * so a CLOSED box session (catalog miss + a valid `?machine=` hint on an image read) is a mirror here
 * too — the two halves of this module must never disagree about who owns a session.
 */
function isMirrorSessionRequest(req, url, sessionId, deps = {}) {
  if (!isForwardedSessionRoute(req && req.method, url && url.pathname)) return false;
  const owner = resolveSessionOwner(req, url, sessionId, deps);
  return !!(owner && owner.machineInstanceId);
}

/**
 * The one refusal shape — the same body forwardLifecycleRequest writes, so the client renders
 * one message for both forwarders, plus `Retry-After: 2` (the reader may retry; the box is down, not
 * the request) and an optional machine-readable `detail`.
 *
 * `code`/`error` are overridable — a RESTARTING box is refused the same way, with
 * `machine_restarting` and "try again in a few seconds", because it is coming back. Both default to
 * the original unreachable shape, so every existing caller is byte-identical.
 *
 * `retryAfterSec` likewise
 * defaults to today's 2; only the known-dead-link refusal passes the link's own RTO.
 *
 * `status` defaults to today's 503,
 * so every existing caller is byte-identical; the unprovable owner route is the one caller that
 * passes 403 — its refusal is an AUTHORIZATION answer, not an availability one, and a 5xx there would
 * tell the page (and any client) to retry a request that can never succeed.
 *
 * @returns {true} always — the request was answered here (never falls through to a local handler).
 */
function _refuse(res, mirror, machineName, detail, { code = 'machine_unreachable', error = '', extras = null, retryAfterSec = 2, status = 503 } = {}) {
  const label = _refusalLabel(machineName, mirror);
  // The plain-words counterpart of the refusal, so a client shows text and never maps a code. Only a
  // 503 dial-failure body carries it: a 4xx (the unprovable owner) is an authorization answer, not a
  // dial failure, and stays byte-identical. The dial code is the `detail` when the caller named one
  // (the transport's own code), else the body's `code`. The require is lazy so this file's load graph
  // is unchanged; remote-machine-catalog-forward is already loaded through lib/remote-machine-catalog.
  const dialCode = _string(detail, 120) || code;
  const payload = {
    ok: false,
    code,
    error: error || `Machine ${label} is unreachable`,
    machine: _string(mirror && mirror.machineInstanceId, 160),
    machineName: _string(machineName, 200),
    ...(status === 503 ? { message: require('./remote-machine-catalog-forward').dialFailureMessage(dialCode, label) } : {}),
    ...(detail ? { detail } : {}),
    // The reach facts (since/last_error/path/hint) and,
    // for a transcript read whose box the hub holds a copy of, the cached transcript. Additive: a
    // caller that passes no extras writes today's exact body.
    ...(extras || {}),
  };
  const body = JSON.stringify(payload);
  // A client that already hung up (the abort path) has a destroyed res: writing to it would only
  // raise a second, uninteresting error on the way out.
  if (!res.headersSent && !res.writableEnded && !res.destroyed) {
    res.writeHead(status, {
      'Content-Type': 'application/json',
      'Content-Length': Buffer.byteLength(body),
      'Retry-After': String(retryAfterSec),
    });
    res.end(body);
  }
  return true;
}

/**
 * The relay's link-state verdict for one machine — `{ silentForMs, rtoMs }` or null. Reads
 * only: the links are the relay's own list (`d.listLinks` is the test seam) and the verdict is
 * lib/relay-link-state.js `machineLinkDown`; nothing is stored here. Lazy: the relay module is only
 * loaded on a forwarded route, so this module's load graph is unchanged.
 */
function _knownDeadLink(machineInstanceId, d) {
  const links = typeof d.listLinks === 'function' ? d.listLinks() : require('./remote-machine-link').listLinks();
  const now = typeof d.now === 'function' ? d.now() : Date.now();
  return require('./relay-link-state').machineLinkDown(links, machineInstanceId, now);
}

/**
 * Entry point. Returns `false` (the caller runs its local handler with the request stream
 * untouched) unless `sessionId` is a MIRROR id AND `(req.method, url.pathname)` is in
 * FORWARDED_SESSION_ROUTES. Otherwise it fully answers `res` and resolves `true`.
 *
 * Never throws, and never reads `req` before it has decided (a non-forwarded route leaves
 * `req.readableFlowing === null`).
 *
 * @param {import('http').IncomingMessage} req
 * @param {import('http').ServerResponse} res
 * @param {URL} url
 * @param {string} sessionId   already decoded
 * @param {{catalog?, buildPeerControlHeaders?, fetchImpl?, env?, deadlineMs?, setTimeoutFn?,
 *          clearTimeoutFn?}} [deps]
 * @returns {Promise<boolean>}
 */
async function maybeForwardSessionRequest(req, res, url, sessionId, deps = {}) {
  const d = deps || {};
  // 1. A route this module does not own is never even looked up — the request stream stays virgin.
  if (!isForwardedSessionRoute(req && req.method, url && url.pathname)) return false;

  // 2. The ONE ownership decision (local Map first). A local or unclaimed id falls through.
  //    The SAME resolver the predicate above uses — catalog hit first, then the closed route set's
  //    `?machine=` owner hint — so the dispatch and the forward can never disagree. Everything after
  //    this step is unchanged: health refusals, peer credential, buildTargetUrl, streamForward.
  const catalog = d.catalog || catalogDefault;
  const mirror = resolveSessionOwner(req, url, sessionId, d);
  if (!mirror || !mirror.machineInstanceId) return false;

  // 3. A registered machine with no usable row, or one known to be down, is refused here —
  //    never acted on locally.
  const machine = typeof catalog.machineRowForMirror === 'function' ? catalog.machineRowForMirror(mirror, d) : null;
  const machineName = _string(machine ? machine.displayName : mirror.machineName, 200);
  // The ONE place the refusal's additive facts are
  // built — the reach facts for any refusal, plus the hub-replica transcript for a transcript read.
  // Lazy require: the module is a leaf (node:os) and its db read is itself lazy, so this keeps the
  // forwarder's load graph unchanged.
  const refusalExtras = ({ dialCode = '', dialled = false } = {}) => require('./remote-session-cached-read').buildRefusalExtras({
    method: req && req.method, pathname: url && url.pathname, sessionId, mirror, machine, dialCode, dialled, deps: d,
  });
  if (!machine) return _refuse(res, mirror, machineName, 'machine_row_unavailable', { extras: refusalExtras() });
  if (_string(machine.health, 40) === 'unreachable') {
    // Name WHY — a row whose probe saw a DIFFERENT instance id answer reads
    // `identity_changed: <new>`, not a bare `machine_unreachable`. lib/session-context-locator.js
    // `skipReasonOf` is the ONE reason vocabulary; required lazily like this file's other request-time
    // requires, so the forwarder's load graph is unchanged.
    const reason = require('./session-context-locator').skipReasonOf(machine).detail;
    return _refuse(res, mirror, machineName, reason || 'machine_unreachable', { extras: refusalExtras() });
  }
  // A box inside its planned-restart grace is refused the same way, with its own
  // code — the client shows "restarting, try again", not "unreachable".
  if (_string(machine.health, 40) === 'restarting') {
    return _refuse(res, mirror, machineName, 'machine_restarting', { code: 'machine_restarting', error: `Machine ${machineName} is restarting — try again in a few seconds`, extras: refusalExtras() });
  }
  // A
  // circuit breaker on a link the hub already KNOWS is dead. A READ whose box link is silent/closed with
  // no successful dial since it went silent answers 503 `machine_link_down` NOW, instead of holding one
  // of the page's six HTTP/1.1 connections for the pinned dial ceiling (up to 30 s). The
  // link's own redial is the half-open probe: its next hello clears `silentSince` and reads forward
  // again. A mutation (POST/PUT/DELETE — a queued prompt send) keeps today's path exactly: a queued
  // send is never refused early.
  if (_string(req && req.method, 10).toUpperCase() === 'GET') {
    const down = _knownDeadLink(machine.instanceId || mirror.machineInstanceId, d);
    if (down) {
      return _refuse(res, mirror, machineName, 'machine_link_down', {
        code: 'machine_link_down',
        error: `Machine ${_refusalLabel(machineName, mirror)} is not responding — try again in a few seconds`,
        retryAfterSec: Math.max(1, Math.ceil(down.rtoMs / 1000)),
        extras: { ...refusalExtras(), silentForMs: down.silentForMs },
      });
    }
  }

  // 4. The peer credential is the ONLY authorization on the wire. No credential configured
  //    means this hub cannot be a peer of that box — refuse rather than send an unauthenticated
  //    request that would come back as an opaque 401. The box's instance id is passed
  //    through so the credential is chosen per TARGET (pool vs env) exactly as
  //    lib/remote-machine-proxy.js's forwardMachineHttp does.
  //
  // 4a. On the three owner rows the hub speaks FOR the owner — strip any inbound
  //     copy of the assertion and mint this hub's own, and ONLY when this hub's ownerAuthOf passed.
  //     Nowhere else is the request or its headers touched.
  //
  //     The SAME four rows also carry the page's desktop-browser credential. The
  //     inbound `x-ctm-owner-device` header is stripped here (a client-sent copy is request metadata,
  //     never a credential — the strip is what makes the header the HUB's to write, exactly like the
  //     assertion), and the value comes from the `ctm_owner_device` COOKIE alone. No other cookie and no
  //     other header is read or forwarded; a route outside OWNER_ASSERTED_ROUTES is never touched.
  const ownerRoute = isOwnerAssertedRoute(req && req.method, url && url.pathname);
  if (ownerRoute && req && req.headers) delete req.headers[OWNER_DEVICE_HEADER];
  const ownerDevice = ownerRoute ? ownerDeviceCookieValue(req) : '';
  // The hub vouches with
  // its OWN assertion for a page whose cookie row THIS hub holds (branch (e)), so the box needs no copy
  // of the row (a coordinator box never asks anyone, desktop-owner-priming.js). Branch (e) reads only
  // the attached row, so attach it BEFORE the mint, exactly as `_serveLocal` primes before the gate.
  if (ownerRoute && ownerDevice && req && !req.ctmOwnerDevice) await _primeHubOwnerDevice(req, d);
  const ownerAssert = _ownerAssertValueFor(req, url, d);

  // 4a-ii. An owner-asserted
  //     route whose mint is EMPTY is refused HERE, by the hub — never forwarded. The empty mint means
  //     this hub holds no owner proof for the request (`ownerAuthOf` failed: a loopback curl, a lane
  //     bearer, an unrelated/unproven peer), and the box would refuse it too (owner-auth.js branch
  //     (c), `auth.proven !== true`). Answering locally is not a widening — it is the SAME refusal,
  //     decided at the first hop that already knows the answer, so the owner's view stops depending on
  //     the box's version (a box older than the fix answers the legacy `owner_auth_required`). No
  //     fetch is made and no request body is read: the refusal is written before the streaming/buffering
  //     path is reached. A route outside OWNER_ASSERTED_ROUTES is untouched (the mint is '' for it too,
  //     but `isOwnerAssertedRoute` is false, so the non-owner list/stream forwards are unchanged).
  //
  //     A `ctm_owner_device` cookie is the SECOND way this hop can speak for the owner, so
  //     the hub-local refusal must NOT fire for it — the request is forwarded (signed, with the covered
  //     header) and the BOX decides (branches (d)/(e)). Refusing here would make the desktop credential
  //     reachable only on the machine the page already runs on, defeating the point.
  if (!ownerAssert && !ownerDevice && ownerRoute) {
    return _refuse(res, mirror, machineName, undefined, {
      status: 403,
      code: 'owner_session_required',
      error: 'Owner sign-in required on this page',
      extras: { ...refusalExtras(), answeredBy: 'hub' },
    });
  }

  // 4b. When this hub DOES speak for the owner the forward is SIGNED — the
  //     box admits branch (c) only for a caller whose identity came from its RFC 9421 signature
  //     (`auth.proven`). `buildPeerControlHeaders` signs `@method` + `@path` + `content-digest` (+
  //     `x-ctm-owner-device` when the desktop credential rides along), so it is told exactly
  //     what will be sent. The digest must describe the bytes actually sent, so a body-carrying owner
  //     row (approve/deny) is read into memory first — a small JSON nonce, capped by
  //     OWNER_FORWARD_BODY_MAX_BYTES — and replayed to `streamForward` from the buffered bytes; GET
  //     rows (pending/card) have no body and sign `''`. A body that cannot be read, or that exceeds
  //     the cap, is refused here rather than forwarded under a signature that lies about its payload.
  //     A caller this hub does NOT read as the owner (the very next lines) is forwarded exactly as
  //     before: unchanged headers, no signature, request stream untouched.
  let forwardReq = req;
  let ownerHeaders = { instanceId: machine.instanceId };
  if (ownerAssert || ownerDevice) {
    const verb = _string(req && req.method, 12).toUpperCase();
    let ownerBody = '';
    if (verb !== 'GET' && verb !== 'HEAD') {
      const read = await _readOwnerRequestBody(req);
      if (!read.ok) return _refuse(res, mirror, machineName, read.code, { extras: refusalExtras() });
      ownerBody = read.buffer;
      forwardReq = _bufferedRequestBody(req, read.buffer);
    }
    ownerHeaders = {
      instanceId: machine.instanceId, method: verb, path: url && url.pathname, body: ownerBody,
      // The signer covers the SAME value the wire carries, so the box's proof implies coverage.
      ...(ownerDevice ? { ownerDevice } : {}),
    };
  }

  const buildHeaders = typeof d.buildPeerControlHeaders === 'function'
    ? d.buildPeerControlHeaders
    : buildPeerControlHeadersDefault;
  let peerHeaders;
  try {
    peerHeaders = buildHeaders(d.env || process.env, ownerHeaders);
  } catch (error) {
    // When this hop speaks for the owner it DESCRIBED the request
    // (`ownerHeaders.method`/`path` above) and asked for a signature. `buildPeerControlHeaders` now
    // refuses (a `PeerSignError`, code `peer_sign_failed`) rather than hand back unsigned headers the
    // box would reject `403 relay_actor_untrusted … (unsigned)`. Surface the SAME named refusal.
    if (error && error.code === 'peer_sign_failed') {
      return _refuse(res, mirror, machineName, 'peer_sign_failed', {
        code: 'peer_sign_failed',
        error: `peer_sign_failed: ${_string(error.reason, 120) || 'signer_threw'}`,
        extras: refusalExtras(),
      });
    }
    throw error;
  }
  if (!peerHeaders) return _refuse(res, mirror, machineName, 'peer_credential_missing', { extras: refusalExtras() });
  if (ownerAssert) peerHeaders[OWNER_ASSERT_HEADER] = ownerAssert;
  if (ownerDevice) peerHeaders[OWNER_DEVICE_HEADER] = ownerDevice;

  // Caller-injected first, then the transport configured at this hub's composition root (the
  // row-pinned fetch), then the egress-aware `meshFetch`.
  const fetchImpl = typeof d.fetchImpl === 'function'
    ? d.fetchImpl
    : (typeof d.fetch === 'function' ? d.fetch : _defaultFetchImpl());
  if (typeof fetchImpl !== 'function') return _refuse(res, mirror, machineName, 'fetch_unavailable', { extras: refusalExtras() });

  // 5. The same path and query, minus what belongs to the first hop.
  const target = buildTargetUrl(machine.url, url);
  if (!target) return _refuse(res, mirror, machineName, 'machine_url_invalid', { extras: refusalExtras() });

  // The idle-abort refusal names the registry name, else the ONE label policy — never the url or the raw id.
  const machineLabel = _refusalLabel(machineName, mirror);

  // 6/7. The abort path — the request's own close only counts while the message is INCOMPLETE
  // the response's only while nothing has been written yet; the 30 s headers deadline is injected
  // through deps (`setTimeoutFn`/`clearTimeoutFn`) so tests fire it by hand. All of it lives in
  // lib/peer-stream-forward.js, moved verbatim.
  return streamForward(forwardReq, res, {
    targetUrl: target,
    peerHeaders,
    requestHeaders: SESSION_REQUEST_HEADERS,
    responseHeaders: SESSION_RESPONSE_HEADERS,
    deadlineMs: d.deadlineMs,
    // The machine label for the one rate-limited dial-failure log line — the instance id, which
    // is what an operator greps for (never the box url).
    logLabel: machine.instanceId, /* machine-id-ok: an operator log line, not owner-facing text */
    // The refusal body belongs to the session forwarder — the same 503
    // `machine_unreachable` + `Retry-After: 2` body `_refuse` writes for every other detail.
    //
    // The ONE idle/no-headers abort detail (`'timeout'`, minted by
    // lib/peer-stream-forward.js:343) is the machine being SLOW, not down — the same 503 refusal
    // shape answered with its own `machine_slow` code and `retryable:true` (so the client renders
    // "… is slow to answer — retrying" instead of a red outage). Every other detail is byte-identical
    // to today's `machine_unreachable` body.
    refuse: (detail) => (detail === 'timeout'
      ? _refuse(res, mirror, machineName, detail, {
          code: 'machine_slow',
          error: `${machineLabel} is slow to answer — retrying`,
          extras: { ...refusalExtras({ dialCode: detail, dialled: true }), retryable: true },
        })
      : _refuse(res, mirror, machineName, detail, { extras: refusalExtras({ dialCode: detail, dialled: true }) })),
    fetchImpl,
    setTimeoutFn: d.setTimeoutFn,
    clearTimeoutFn: d.clearTimeoutFn,
  });
}

/**
 * On the four OWNER-ASSERTED
 * grant rows, one bounded ASYNC pre-step primes THIS box's desktop-token store from the coordinator
 * BEFORE the route's local handler reaches the SYNCHRONOUS owner gate
 * (`lib/program/owner-auth.js#ownerAuthOf`). A member box that is not the coordinator has never seen
 * the page's row, so without it the owner's click on a hub page is refused there even though the
 * coordinator knows the token. The primer itself is a no-op for every non-owner request
 * (and on the coordinator), and every OTHER route keeps the exact synchronous same-tick contract
 * (`tests/remote-session-messages-forward.test.js`): it is entered only when
 * `isOwnerAssertedRoute` is true.
 */
function _serveLocal(req, res, url, encodedSessionId, localHandler, deps) {
  if (!isOwnerAssertedRoute(req && req.method, url && url.pathname)) {
    return localHandler(req, res, url, encodedSessionId);
  }
  let priming = null;
  try {
    priming = require('./desktop-owner-priming');
  } catch {
    priming = null; // REPORT: no primer in this process ⇒ the owner gate refuses exactly as before
  }
  if (!priming || typeof priming.primeOwnerDeviceRow !== 'function') {
    return localHandler(req, res, url, encodedSessionId);
  }
  // The owner-route predicate is INJECTED (never required back) so the primer keeps the ONE definition
  // of "which rows are owner-asserted" that lives here, without a lib dependency cycle.
  return Promise.resolve(priming.primeOwnerDeviceRow(req, { ...(deps || {}), isOwnerAssertedRoute }))
    .catch(() => undefined) // REPORT: the primer already refuses on every fault; it must never break the route
    .then(() => localHandler(req, res, url, encodedSessionId));
}

/**
 * Serve `localHandler` for a local or unclaimed id (same tick, request untouched), or forward a mirror id.
 * @param {import('http').IncomingMessage} req
 * @param {import('http').ServerResponse} res
 * @param {URL} url
 * @param {string} encodedSessionId  the raw path segment (route param '1')
 * @param {(req, res, url, encodedSessionId) => any} localHandler
 * @param {object} [deps]  passed through to isMirrorSessionRequest / maybeForwardSessionRequest
 */
function serveMirrorOrLocal(req, res, url, encodedSessionId, localHandler, deps = {}) {
  let sessionId = '';
  try { sessionId = decodeURIComponent(String(encodedSessionId || '')); }
  catch { return _serveLocal(req, res, url, encodedSessionId, localHandler, deps); } // expected: a malformed id is the local handler's 4xx to give
  if (!isMirrorSessionRequest(req, url, sessionId, deps)) return _serveLocal(req, res, url, encodedSessionId, localHandler, deps);
  return maybeForwardSessionRequest(req, res, url, sessionId, deps)
    .then((forwarded) => (forwarded ? undefined : _serveLocal(req, res, url, encodedSessionId, localHandler, deps)));
}

/**
 * The `x-ctm-owner-device` value an OWNER forward must carry — the page's
 * `ctm_owner_device` cookie value, after any inbound copy of the header is STRIPPED. The header is the
 * forwarder's to write and the client's never: stripping makes that explicit, and reading the
 * COOKIE alone is what keeps a page-sent header from ever being a credential. This is the ONE definition
 * of the strip+copy rule; the four grant rows above apply it inline and the owner-ask decide forward
 * (`lib/owner-asks-decide.js#_dialHeaders`) calls it, so the two can never drift.
 */
function ownerForwardDeviceValue(req) {
  if (req && req.headers) delete req.headers[OWNER_DEVICE_HEADER];
  return ownerDeviceCookieValue(req);
}

module.exports = {
  FORWARDED_SESSION_ROUTES,
  OWNER_ASSERTED_ROUTES,
  // The composition-root seam for this hub's mirror-dial transport (lib/peer-transport.js
  // `createRowPinnedFetch`). Exported so a caller reads the module itself, as every other lib seam does.
  configure,
  // The default mirror-dial transport, exported so a test can
  // prove the unconfigured dial path signs a pool-bearer dial (tests/peer-row-fetch-wiring.test.js).
  signedMeshFetch,
  // The two image reads allowed to read the
  // `?machine=` owner hint, plus the resolver both entry points share.
  OWNER_HINT_ROUTES,
  OWNER_ASSERT_HEADER,
  // The desktop credential header the four owner rows carry, and the cookie reader it is
  // built from — the same one lib/program/owner-auth.js's branch (e) reads.
  OWNER_DEVICE_HEADER,
  ownerDeviceCookieValue,
  ownerForwardDeviceValue,
  FORWARD_DEADLINE_MS,
  STRIPPED_QUERY_PARAMS,
  maybeForwardSessionRequest,
  isForwardedSessionRoute,
  isOwnerAssertedRoute,
  isOwnerHintRoute,
  // The strip+mint rule on its own, for the owner-ask decide route — see the
  // function's own header for why it is exported rather than re-implemented there.
  mintOwnerAssertValue,
  resolveSessionOwner,
  isMirrorSessionRequest,
  serveMirrorOrLocal,
};

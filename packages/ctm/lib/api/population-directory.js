'use strict';

// The DEMAND-ONLY directory surface.
//
//   POST /api/pool/directory/member  (sync, mutation)         the ONE bounded membership
//                                                             announcement a primary/standby accepts.
//   GET  /api/pool/directory         (read + peerControl)      a paged, keyset-ordered read of the
//                                                             local snapshot, or ONE proxy read to
//                                                             the pinned primary from a non-root.
//
// AUTH. The member row is a `sync` mutation and the HANDLER independently requires an
// authenticated caller with a non-empty `req.ctmAuth.peerInstanceId` AND the receiver's CURRENT pool
// secret — a grace/env/read/owner principal is refused by name. A body/query/header "actor" is
// never read: the source identity is the authenticated peer id and nothing else.
//
// The directory READ carries `read` + `peerControl` too, because the pool peer bearer's ONLY scopes
// are `sync` + `peer-control` (lib/auth-context.js), so a machine-to-machine exact lookup would
// otherwise be refused `insufficient_scope` at the wall. It stays an ORDINARY AUTHORIZED READ for
// every other caller — no step-up, no mutation, no secret in the response — and the HANDLER mirrors
// the member route for the peer class itself: a peer principal must be authenticated, carry a
// non-empty peer instance id, present this machine's CURRENT pool secret and resolve to a KNOWN,
// ENABLED, registered pool-member row before a single row is served.
//
// WHAT IT NEVER RETURNS. No secret, no configuration echo, no full-roster dump and no bearer token.
// A refusal is one of lib/population-directory.js's closed business codes; a raw transport message or
// stack never reaches a caller.

const { registerApiRoutes } = require('../api-router');
const { PEER_CONTROL_SCOPE } = require('../auth-rules');
const directory = require('../population-directory');

let _deps = {
  pool: null,
  db: null,
  registry: null,
  peerHeaders: null,
  selfMember: null,
  readJsonRequestBody: null,
  sendJsonResponse: null,
  transport: null,
  // The roster sync's `readNow`, injected by the composition (or a test). Absent,
  // the module falls back to the production singleton — see `_rosterReadNow`.
  rosterSync: null,
};

function _defaultDeps() {
  return {
    pool: null,
    db: null,
    registry: null,
    peerHeaders: null,
    selfMember: null,
    readJsonRequestBody: null,
    sendJsonResponse: null,
    transport: null,
    rosterSync: null,
  };
}

function configure(deps = {}) {
  _deps = { ..._deps, ...(deps && typeof deps === 'object' ? deps : {}) };
  // The directory read lists THIS machine through the same own-roster entry the join uses,
  // so the core is told about it here rather than guessing from a `machines` row that does not exist.
  // Only ever SET: a partial configure from one entrypoint must not clear what the other wired.
  if (typeof _deps.selfMember === 'function') directory.configure({ selfMember: _deps.selfMember });
  // The poke fan-out dials from the CORE with this machine's per-target peer
  // credential — the SAME one the member POST relays with, so the two lanes can never disagree.
  directory.configure({ pokeHeadersFor: (instanceId) => _peerHeadersFor(instanceId) });
}

/**
 * The roster sync's forced read. Injected through the composition when present;
 * otherwise the production singleton (a lazy require, not a module-load edge, so this file keeps its
 * own require graph — and no cycle — unchanged).
 */
function _rosterReadNow(args) {
  const injected = _deps.rosterSync;
  if (injected && typeof injected.readNow === 'function') {
    try { return injected.readNow(args); } catch { return null; }
  }
  try {
    const singleton = require('../population-roster-sync');
    return typeof singleton.readNow === 'function' ? singleton.readNow(args) : null;
  } catch {
    return null; // expected: no roster sync in this tree — the poke is a reported no-op, never a throw
  }
}

function _resetForTests() {
  _deps = _defaultDeps();
  directory._resetForTests();
}

function _send(res, status, payload) {
  if (typeof _deps.sendJsonResponse === 'function') return _deps.sendJsonResponse(res, status, payload);
  const body = JSON.stringify(payload || {});
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body), 'Cache-Control': 'no-store' });
  res.end(body);
}

function _pool() {
  const source = _deps.pool;
  if (typeof source === 'function') return source();
  return source || require('../machine-pool').getMachinePool();
}

/** The current bearer a caller presented, verbatim ('' when none). */
function _bearer(req) {
  const header = String((req && req.headers && req.headers.authorization) || '');
  const match = /^Bearer\s+(\S+)$/i.exec(header.trim());
  return match ? match[1] : '';
}

/** This machine's credential for ONE target (the per-target rule). */
function _peerHeadersFor(instanceId) {
  if (typeof _deps.peerHeaders === 'function') {
    try { return _deps.peerHeaders(instanceId) || {}; } catch { return {}; }
  }
  try {
    return require('../remote-machine-create').buildPeerControlHeaders(process.env, { instanceId }) || {};
  } catch {
    return {}; // expected: no credential configured — the call goes out anonymous and is refused
  }
}

/**
 * The non-negotiable local guards, checked INDEPENDENTLY of one another:
 *   1. `req.ctmAuth.authenticated === true` — not merely "has the peer-control chip" or "carries a
 *      peer id". A principal assembled from a bearer whose signature/format the auth context did not
 *      accept must never reach the directory just because a scope flag or an id field was present.
 *   2. a non-empty authenticated peer instance id (the ONLY source identity this route reads).
 *   3. the peer-control capability on an evaluated principal.
 * The pool secret is then required to be the CURRENT one (never the rotation grace, an env token or an
 * owner credential) by `_refuseStaleSecret`.
 */
function _refuseNonPeer(req, res) {
  const auth = req && req.ctmAuth;
  const peerInstanceId = String((auth && auth.peerInstanceId) || '');
  if (auth?.authenticated !== true || !_isPeerPrincipal(auth) || !peerInstanceId) {
    _send(res, directory.statusForCode('directory_peer_required'), { ok: false, code: 'directory_peer_required' });
    return true;
  }
  return false;
}

/** The peer-control chip on an evaluated principal — the ONE caller class the pool peer bearer mints. */
function _isPeerPrincipal(auth) {
  const scopes = auth && auth.scopes;
  return !!scopes && (scopes instanceof Set ? scopes.has(PEER_CONTROL_SCOPE) : Array.isArray(scopes) && scopes.includes(PEER_CONTROL_SCOPE));
}

/**
 * The directory READ serves two caller classes. An ordinary authorized LOCAL read (no
 * peer chip — the browser, the CLI) is unchanged: the router wall already authorized it, and this route
 * still carries no secret and mutates nothing. A PEER caller — the machine-proxy / hub-bridge exact
 * lookup leg, the class the shared pool bearer mints — is held to the member route's OWN standard before
 * it sees a single row: authenticated, a non-empty authenticated peer instance id, this machine's
 * CURRENT pool secret (never the rotation grace, an env token or an owner credential) and a KNOWN,
 * ENABLED, registered pool-member row for that id. The identity is `req.ctmAuth` and nothing else — no
 * body/query/header "actor" is ever read, and no owner is invented for an anonymous caller.
 *
 * WHY: `peerControl` ADDS the peer bearer to a row's normal reach, so admitting it to this row must not
 * turn an ordinary read into a fleet-metadata channel for an unknown principal.
 */
function _refusePeerCaller(req, res) {
  const auth = req && req.ctmAuth;
  if (!_isPeerPrincipal(auth)) return false;
  if (auth?.authenticated !== true || !String(auth.peerInstanceId || '')) {
    _send(res, directory.statusForCode('directory_peer_required'), { ok: false, code: 'directory_peer_required' });
    return true;
  }
  if (_refuseStaleSecret(req, res)) return true;
  if (!directory.isKnownEnabledPoolMember(auth.peerInstanceId)) {
    _send(res, directory.statusForCode('directory_source_unknown'), { ok: false, code: 'directory_source_unknown' });
    return true;
  }
  return false;
}

function _refuseStaleSecret(req, res) {
  if (_pool().isCurrent(_bearer(req))) return false;
  _send(res, directory.statusForCode('directory_secret_stale'), { ok: false, code: 'directory_secret_stale' });
  return true;
}

/** A bounded JSON body read: over the cap is 413 (`directory_request_too_large`), never an empty success. */
function _readJson(req, limitBytes) {
  if (typeof _deps.readJsonRequestBody === 'function') {
    return Promise.resolve()
      .then(() => _deps.readJsonRequestBody(req, { limitBytes }))
      .then((body) => ({ ok: true, body: body && typeof body === 'object' ? body : {} }))
      .catch((error) => {
        const code = String((error && error.code) || '');
        const message = String((error && error.message) || '');
        if (code === 'request_body_too_large' || message === 'request_body_too_large' || Number(error && error.status) === 413) {
          return { ok: false, code: 'directory_request_too_large' };
        }
        return { ok: false, code: 'directory_member_invalid' };
      });
  }
  return new Promise((resolve) => {
    const chunks = [];
    let size = 0;
    let settled = false;
    const finish = (value) => { if (!settled) { settled = true; resolve(value); } };
    req.on('data', (chunk) => {
      if (settled) return;
      size += chunk.length;
      if (size > limitBytes) { chunks.length = 0; finish({ ok: false, code: 'directory_request_too_large' }); return; }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      if (!text.trim()) { finish({ ok: true, body: {} }); return; }
      try {
        const parsed = JSON.parse(text);
        finish({ ok: true, body: parsed && typeof parsed === 'object' ? parsed : {} });
      } catch { finish({ ok: false, code: 'directory_member_invalid' }); }
    });
    req.on('error', () => finish({ ok: false, code: 'directory_member_invalid' }));
    req.on('aborted', () => finish({ ok: false, code: 'directory_member_invalid' }));
  });
}

function _fail(res, code, extra) {
  const payload = { ok: false, code: String(code) };
  if (extra && typeof extra === 'object') {
    for (const key of ['field', 'targetInstanceId']) {
      const value = extra[key];
      if (typeof value === 'string' && value) payload[key] = value;
    }
  }
  // The poke route's own two refusals carry their statuses in the poke module's
  // POKE_FAIL_STATUS (re-exported by the core); every other code is the directory family's table.
  return _send(res, directory.POKE_FAIL_STATUS[code] || directory.statusForCode(code) || 500, payload);
}

/**
 * The receiver CORE of the membership announcement, callable with an
 * ALREADY-AUTHENTICATED source id. The HTTP route below passes the peer principal it verified; the
 * `population.directory_announce` op passes the machine id the LINK authenticated
 * (lib/hub-bridge-population-ops.js). One code path, so the two lanes can never drift.
 *
 * `options.requireOwnId` is set by the RELAYED lane only. A relay knows which box it speaks
 * for, so a relayed announcement is admitted only when the row it carries names THE MACHINE THAT SENT
 * IT — a member authors its own record and nothing else, whoever the hub forwards it for. The direct
 * HTTP lane keeps its pre-existing rule, where a standby's copy legitimately arrives from the pinned
 * primary and names a third party.
 *
 * @returns {Promise<{ok: boolean, code: string, directoryState?: object}>} — never throws.
 */
async function receiveMemberAnnouncement(peerInstanceId, body, options = {}) {
  let validated = null;
  try {
    validated = directory.validateMemberUpsert({
      body,
      peerInstanceId,
      isPoolMember: (id) => _pool().isMember(id),
      requireOwnId: options && options.requireOwnId === true,
    });
  } catch (error) {
    return { ok: false, code: (error && error.code) || 'directory_member_invalid' };
  }

  let result = null;
  try {
    result = await directory.applyMemberUpsert({
      member: validated.member,
      db: _deps.db,
      pool: _pool(),
      noteRegistryChanged: () => {
        const registry = _deps.registry;
        if (registry && typeof registry.noteRegistryChanged === 'function') registry.noteRegistryChanged();
      },
    });
  } catch (error) {
    return { ok: false, code: (error && error.code) || 'directory_unavailable' };
  }

  // The primary is the only relay. It forwards the SAME ONE row to its pinned standby, EXACTLY
  // once; a standby never relays (no root-to-root loop), so a second hop cannot happen.
  let directoryState = directory.directoryState('ok', '');
  // A primary never relays a member's OWN row back to that member: when the announcing machine IS the
  // standby, the standby refuses a row for itself (`directory_member_invalid`), the relay reads as
  // 'partial', and the member never records an acknowledgement — so it re-announced every 30 s
  // forever (the directory announce is refused each round).
  const standbyId = String(validated.assignment.coordinatorIds[1] || '');
  if (validated.role === 'primary' && !(standbyId && standbyId === validated.member.instanceId)) {
    const relay = await directory.announceMembership({
      member: validated.member,
      headers: _peerHeadersFor(validated.assignment.coordinatorIds[1] || ''),
      transport: _deps.transport,
    });
    directoryState = directory.directoryState(relay.state, relay.code);
  }
  return {
    ok: true,
    code: result.replayed ? 'directory_member_replayed' : 'directory_member_applied',
    directoryState,
  };
}

/**
 * ONE bounded membership announcement. The receiver is this machine (a configured primary or
 * standby), the source is the authenticated peer, and a primary relays the SAME ONE row to its
 * standby exactly once. The write itself is `receiveMemberAnnouncement` above — this handler is the
 * HTTP half: the peer guards, the bounded body read, and the status mapping.
 */
async function handleDirectoryMemberPost(req, res) {
  if (_refuseNonPeer(req, res)) return;
  if (_refuseStaleSecret(req, res)) return;
  const read = await _readJson(req, directory.MEMBER_BODY_LIMIT_BYTES);
  if (!read.ok) return _fail(res, read.code);

  const peerInstanceId = String((req.ctmAuth && req.ctmAuth.peerInstanceId) || '');
  const answer = await receiveMemberAnnouncement(peerInstanceId, read.body, { requireOwnId: false });
  if (answer.ok !== true) return _fail(res, answer.code);
  return _send(res, 200, { ok: true, code: answer.code, directoryState: answer.directoryState });
}

/** The poke body is exactly two non-negative safe ints, or it is `bad_poke`. */
function _normalizePokeBody(body) {
  const rev = body && body.rev;
  const assignmentRevision = body && body.assignmentRevision;
  if (!Number.isSafeInteger(rev) || rev < 0) return null;
  if (!Number.isSafeInteger(assignmentRevision) || assignmentRevision < 0) return null;
  return { rev, assignmentRevision };
}

/**
 * The poke is admitted only from a peer that IS one of the receiver's two pinned
 * coordinators (`coordinatorIds[0]`/`[1]` at the receiver's CURRENT assignment). The peer id is read
 * the SAME way the member POST reads it — `req.ctmAuth.peerInstanceId` and nothing else, never a
 * body/query/header "actor".
 */
function _isCoordinatorPeer(req) {
  const peer = String((req.ctmAuth && req.ctmAuth.peerInstanceId) || '');
  if (!peer) return false;
  const configuration = directory.currentConfiguration();
  const assignment = configuration && configuration.configured === true ? configuration.assignment : null;
  const roots = assignment && Array.isArray(assignment.coordinatorIds) ? assignment.coordinatorIds : [];
  return peer === String(roots[0] || '') || peer === String(roots[1] || '');
}

/**
 * The ROWLESS poke. The receiver's coordinator says "the directory
 * you pull from me changed — read it now". It carries no row, so it can only ever cost this machine one
 * authenticated read from the real coordinator; the guards are the member POST's own (`_refuseNonPeer`
 * then `_refuseStaleSecret`), plus the coordinator identity of the authenticated peer. The read itself
 * is the roster sync's `readNow` — single-flight, ETag-conditional, and it resets the 300 s pull — so
 * the handler answers `202 {scheduled:true}` WITHOUT waiting on it (a poke is a nudge, not a write).
 */
async function handleDirectoryChangedPost(req, res) {
  if (_refuseNonPeer(req, res)) return;
  if (_refuseStaleSecret(req, res)) return;
  const read = await _readJson(req, directory.MEMBER_BODY_LIMIT_BYTES);
  if (!read.ok) return _fail(res, read.code);
  const poke = _normalizePokeBody(read.body);
  if (!poke) return _fail(res, 'bad_poke');
  if (!_isCoordinatorPeer(req)) return _fail(res, 'directory_poke_not_coordinator');
  const scheduled = _rosterReadNow({ reason: 'poke', rev: poke.rev });
  if (scheduled && typeof scheduled.catch === 'function') {
    scheduled.catch(() => {
      // expected: `readNow` reports its own refusal and never rejects; this is the never-throw tail.
    });
  }
  return _send(res, 202, { ok: true, scheduled: true });
}

/**
 * ONE page of THIS machine's own snapshot, served to an ALREADY-AUTHENTICATED
 * caller — the `population.directory_read` op, whose caller id is the one the LINK authenticated.
 *
 * It is the GET route's ROOT branch, verbatim: the same `_parseQuery`-shaped arguments, the same
 * `_etagFor` / `localPage` / `_measurePage` helpers, the same early `304` before any enumeration and
 * the same named refusal for a page that cannot be served inside the budget. The caller is held to the
 * route's own PEER standard (`_refusePeerCaller`): this machine's configured root role plus a KNOWN,
 * ENABLED, registered pool-member row for the id the link gave — never a query/body "actor".
 *
 * @returns {Promise<{ok: boolean, status?: number, members?: object[], nextCursor?: string, etag?: string, code?: string}>}
 */
async function readLocalPage(peerInstanceId, args = {}) {
  const peer = String(peerInstanceId || '');
  const configuration = directory.currentConfiguration();
  if (!configuration.configured || !configuration.assignment) return { ok: false, code: 'population_setup_required' };
  if (!directory.isKnownEnabledPoolMember(peer)) return { ok: false, code: 'directory_source_unknown' };
  const assignment = configuration.assignment;
  const role = directory.roleFor(assignment, directory.selfInstanceId());
  if (role !== 'primary' && role !== 'standby') return { ok: false, code: 'directory_role_unavailable' };

  let limit = 0;
  let after = '';
  let tag = '';
  try {
    limit = directory.parseLimit(args ? args.limit : undefined);
    const rawAfter = args && args.after !== undefined && args.after !== null ? String(args.after) : '';
    if (rawAfter && !directory.isStrictId(rawAfter)) throw directory.businessError('directory_query_invalid');
    after = rawAfter;
    tag = directory.parseIfNoneMatch(args ? args.ifNoneMatch : '');
  } catch (error) {
    return { ok: false, code: (error && error.code) || 'directory_query_invalid' };
  }

  const query = { limit, after, instanceId: '' };
  const rosterVersion = _pool().rosterVersion ? _pool().rosterVersion() : {};
  const etag = _etagFor(assignment, rosterVersion, query, configuration.digest);
  // A ROOT holds the verified full membership, so its own query-bound tag really does
  // identify the page and a hit is served with NO enumeration — the same early 304 the route writes.
  if (etag && tag && tag === etag) return { ok: true, status: 304, etag };
  const page = directory.localPage({
    limit,
    after,
    instanceId: '',
    measure: _measurePage(assignment, rosterVersion, query, configuration.digest),
  });
  if (page.oversized) return { ok: false, code: 'directory_response_too_large' };
  return { ok: true, status: 200, members: page.rows, nextCursor: page.nextCursor || '', etag };
}

/** `limit` is the ORIGINAL decimal 1..50 (default 25); `after` and `instanceId` exclude. */
function _parseQuery(url) {
  const params = (url && url.searchParams) || new URLSearchParams();
  const limit = directory.parseLimit(params.get('limit'));
  const after = params.get('after');
  const instanceId = params.get('instanceId');
  if (after && instanceId) throw directory.businessError('directory_query_invalid');
  if (after !== null && after !== '' && !directory.isStrictId(after)) throw directory.businessError('directory_query_invalid');
  if (instanceId !== null && instanceId !== '' && !directory.isStrictId(instanceId)) throw directory.businessError('directory_query_invalid');
  return { limit, after: after || '', instanceId: instanceId || '' };
}

/** The one place the directory's ETag is built, so the early check and the body can never drift. */
function _etagFor(assignment, rosterVersion, query, authorityDigest = null) {
  return directory.directoryEtag(assignment, rosterVersion, query, authorityDigest);
}

/**
 * The ACTUAL encoded page — the same payload `_send` will write, envelope included — is the byte
 * budget `fitPageToByteLimit` measures. No guessed overhead is added to the rows: this closure IS the
 * encoder, built from the assignment/roster/query that are already known at this point.
 */
function _measurePage(assignment, rosterVersion, query, authorityDigest = null) {
  return (rows, nextCursor) => Buffer.byteLength(JSON.stringify(_pagePayloadFor({
    page: { rows, nextCursor },
    assignment,
    rosterVersion,
    query,
    authorityDigest,
    proxied: false,
  })), 'utf8');
}

/** The incoming client tag, bounded by the shared module rule (non-empty string, <= 500 characters). */
function _ifNoneMatch(req) {
  return directory.parseIfNoneMatch(req && req.headers && req.headers['if-none-match']);
}

/** A 304 carries the tag of the thing that IS current — the local page's, or the primary's own. */
function _write304(res, etag) {
  const headers = { 'Cache-Control': 'no-store' };
  if (etag) headers.ETag = etag;
  res.writeHead(304, headers);
  res.end();
}

/** The shared page envelope: bounded rows, the keyset cursor, and the identity of this page. */
function _pagePayloadFor({ page, assignment, rosterVersion, query, authorityDigest = null, proxied }) {
  const etag = _etagFor(assignment, rosterVersion, query, authorityDigest);
  const payload = {
    ok: true,
    members: page.rows,
    nextCursor: page.nextCursor || '',
    revision: Number((rosterVersion && rosterVersion.revision) || 0) || 0,
    etag,
  };
  if (proxied) payload.proxiedFrom = assignment.coordinatorIds[0];
  return payload;
}

/**
 * The demand-only directory read. A configured root serves its own snapshot; every other machine
 * proxies ONCE to the exact pinned primary (never a whole-fleet query). An unconfigured (or
 * unreadable) configuration is a NAMED 409 `population_setup_required`, unchanged; a configured
 * population whose primary is not dialable from here is a NAMED 503 `directory_unavailable`.
 *
 * The ROLE is decided BEFORE any early `304`, because the two roles answer it from
 * different evidence. A primary/standby holds the verified full membership, so its own query-bound
 * ETag really does identify the page and an `If-None-Match` hit is served with no enumeration. A
 * NON-ROOT holds only PARTIAL local membership by design: its local roster version is never
 * authoritative, so it never answers `304` from it and never forwards it as `If-None-Match`. Only the
 * client's OWN tag travels, once, to the exact pinned primary — and a `304` comes back to the client
 * only when the primary itself answered `304`.
 */
async function handleDirectoryGet(req, res, url) {
  let query = null;
  try {
    query = _parseQuery(url);
  } catch (error) {
    return _fail(res, (error && error.code) || 'directory_query_invalid');
  }
  const configuration = directory.currentConfiguration();
  if (!configuration.configured || !configuration.assignment) {
    return _fail(res, 'population_setup_required');
  }
  // An unconfigured population keeps its own named 409 for EVERY caller class; only once there is
  // a directory to read is a PEER caller held to the member route's own standard.
  if (_refusePeerCaller(req, res)) return;
  const assignment = configuration.assignment;
  const incomingTag = _ifNoneMatch(req);
  const role = directory.roleFor(assignment, directory.selfInstanceId());
  if (role === 'primary' || role === 'standby') {
    const rosterVersion = _pool().rosterVersion ? _pool().rosterVersion() : {};
    // The tag identifies THIS PAGE (assignment + roster revision + limit/after/instanceId), so a
    // client holding page 1's tag can never be told page 2 is unchanged. It is computed from the
    // configuration, the roster version and the parsed query ONLY — no row is read for it — and the
    // early 304 therefore happens BEFORE any enumeration, so a fresh client costs no registry scan.
    const etag = _etagFor(assignment, rosterVersion, query, configuration.digest);
    if (etag && incomingTag && incomingTag === etag) return _write304(res, etag);
    // The page is fitted against the ACTUAL response payload (envelope included) of THIS query.
    const page = directory.localPage({
      limit: query.limit,
      after: query.after,
      instanceId: query.instanceId,
      measure: _measurePage(assignment, rosterVersion, query, configuration.digest),
    });
    // A page that cannot be served inside the budget is refused BY NAME — it is never handed over as
    // if it fit, and no row, URL or id is ever truncated to make it fit.
    if (page.oversized) return _fail(res, 'directory_response_too_large');
    const payload = _pagePayloadFor({ page, assignment, rosterVersion, query, authorityDigest: configuration.digest, proxied: false });
    if (etag) res.setHeader('ETag', etag);
    return _send(res, 200, payload);
  }
  // A NON-ROOT proxies ONCE to the exact pinned primary. Its own local roster version is partial
  // by design, so nothing local is ever sent as a tag and nothing local is ever turned into a 304. It
  // never populates its own registry from the answer and gains no ambient interest from asking.
  const base = directory.pinnedRootBase(assignment.coordinatorIds[0]);
  // A configured population whose primary is not a verified, enabled, dialable row HERE has nothing to
  // read: that is `directory_unavailable` (503), never a silent local page and never a setup_required
  // that would suggest the owner has not configured the population.
  if (!base) return _fail(res, 'directory_unavailable');
  const search = new URLSearchParams();
  search.set('limit', String(query.limit));
  if (query.after) search.set('after', query.after);
  if (query.instanceId) search.set('instanceId', query.instanceId);
  const headers = _peerHeadersFor(assignment.coordinatorIds[0]);
  if (incomingTag) headers['If-None-Match'] = incomingTag;
  const transport = _deps.transport && typeof _deps.transport.getDirectory === 'function' ? _deps.transport : null;
  const proxied = transport
    ? await transport.getDirectory({ baseUrl: base, query: `?${search.toString()}`, headers })
    : await directory.requestJson({ baseUrl: base, pathname: directory.DIRECTORY_PATH, method: 'GET', query: `?${search.toString()}`, headers });
  const serverEtag = directory.safeEtag(proxied && proxied.etag);
  // ONLY the primary's own `304` becomes a `304` here, carrying the primary's own tag when it sent one.
  if (proxied && proxied.status === 304) return _write304(res, serverEtag);
  if (!proxied || !proxied.ok) return _fail(res, (proxied && proxied.code) || 'directory_transport_failed');
  // The primary's page and ITS tag are relayed as they are: this machine never re-stamps the payload
  // with its own (partial) revision, and it never invents a tag the primary did not send.
  if (serverEtag) res.setHeader('ETag', serverEtag);
  return _send(res, 200, { ...(proxied.body || {}), ok: true, proxiedFrom: assignment.coordinatorIds[0] });
}

// The router throws on a duplicate EXACT registration, so the group is registered exactly once even
// though BOTH composition entrypoints (lib/api/machines.js and lib/api/machine-pool.js) call this.
let _registered = false;

function register() {
  if (_registered) return;
  _registered = true;
  registerApiRoutes('population-directory', [
    { method: 'POST', path: directory.DIRECTORY_MEMBER_PATH, handler: (req, res) => handleDirectoryMemberPost(req, res) },
    // The rowless poke, in the SAME group as the member row it is the push half of.
    { method: 'POST', path: directory.DIRECTORY_CHANGED_PATH, handler: (req, res) => handleDirectoryChangedPost(req, res) },
    { method: 'GET', path: directory.DIRECTORY_PATH, handler: (req, res, url) => handleDirectoryGet(req, res, url) },
  ]);
}

function _resetRegistrationForTests() {
  _registered = false;
}

module.exports = {
  configure,
  register,
  _resetForTests,
  _resetRegistrationForTests,
  handleDirectoryMemberPost,
  // The poke route's own handler, exported for its direct tests.
  handleDirectoryChangedPost,
  handleDirectoryGet,
  // The two receiver cores the hub-bridge population ops call — one per route, sharing
  // every guard, helper and code path with the HTTP half above.
  receiveMemberAnnouncement,
  readLocalPage,
};

// Install THIS process's directory receiver into the (dependency-free) link
// module, so the hub's `population.directory_announce` / `population.directory_read` ops serve this
// machine's own receiver. Installed here, exactly as lib/population-runtime.js installs its admission
// path, so the lane keeps requiring nothing from the population cluster (no require cycle).
require('../hub-bridge-population-ops').configureProviders({
  directory: { receiveMemberAnnouncement, readLocalPage },
});

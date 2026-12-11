'use strict';

//
// The desktop-browser owner credential: a page on ANY pool machine asks the COORDINATOR for a pairing
// request, the owner taps approve on their already-paired PHONE (never a passkey), and the page's
// machine receives the raw token ONCE, stores the same HASHED row locally and sets an HttpOnly cookie
// (`ctm_owner_device`). Nothing here trusts loopback, fetch metadata, or the plain fact of being
// relayed: a request is created only by a PROVEN machine-pool peer or the coordinator's own
// loopback, and approved only by an owner-proven caller (a phone device token, or a Microsoft owner
// session).
//
// The coordinator ISSUES and VERIFIES:
//   * issue  — `POST /api/auth/desktop-pairing` on the coordinator; the page's machine relays it over
//              the signed peer link, naming itself as `paired_via_instance_id` from its SIGNATURE.
//   * verify — `POST /api/auth/desktop-token/verify` on the coordinator; a box that does not know a
//              token hash asks the coordinator once and caches a POSITIVE answer locally (a negative is
//              never cached). This replaces "immediate pull": no replica lag.
//
// This module owns the pairing store (table `ctm_desktop_pairings`), the peer transport helpers, and
// `resolveDesktopTokenWithCoordinator` (exported for the box fallback and tests). The HTTP doors live in lib/mobile-auth-api.js.

const crypto = require('crypto');
const authStore = require('./mobile-auth-store');
// The coordinator dial in a pool is an `https://<LAN ip>:<peer port>` whose certificate is the pool's
// self-signed peer certificate. It MUST go through the PINNED peer transport (the same one
// lib/hub-bridge-demand.js uses) — a plain `meshFetch`/global fetch fails
// `DEPTH_ZERO_SELF_SIGNED_CERT` and desktop pairing can never start on a non-coordinator machine.
const { loopbackDialUrl } = require('./loopback-dial');
const { peerFetch } = require('./peer-transport');
const { PRE_WIRE_CODES } = require('./dial-outcome');

const DEFAULT_DESKTOP_PAIRING_TTL_MS = 10 * 60 * 1000;

// The poll secret is kept server-side, keyed by request id, on the PAGE's machine (it never goes to the
// browser: `start` answers {id, code, expires_at} only). Process-local is enough — a pairing completes
// inside the 10-minute TTL, and a restart simply expires the request.
const _pollSecrets = new Map();

// The page machine keeps the coordinator's REQUEST and the label
// next to the poll secret so the presence-approve reason text and the signed payload need no extra
// fetch. Process-local, like `_pollSecrets`.
const _presenceRequests = new Map();

// At most ONE helper run per process at a time (a second answers `presence_busy`), and a
// cancelled prompt cools down for 5 s so an accidental dismissal cannot be re-prompted at once.
let _presenceBusy = false;
let _presenceCooldownUntil = 0;
const PRESENCE_COOLDOWN_MS = 5000;
const PRESENCE_REASON_MAX = 200;

const presence = require('./presence-helper');

let _deps = _defaultDeps();

function _defaultDeps() {
  return {
    selfInstanceId: null,       // () => string
    coordinatorId: null,        // () => string
    coordinatorUrl: null,       // (instanceId) => string
    buildPeerControlHeaders: null, // () => (env, deps) => headers|null
    fetchImpl: null,            // () => fetch
    now: () => Date.now(),
  };
}

/** SPARSE merge: a caller hands only the seams it means to replace (tests). */
function configure(deps = {}) {
  if (deps && typeof deps === 'object') _deps = { ..._deps, ...deps };
  return _deps;
}

function _resetForTests() {
  _deps = _defaultDeps();
  _pollSecrets.clear();
  _presenceRequests.clear();
  _presenceBusy = false;
  _presenceCooldownUntil = 0;
}

function nowMs() {
  return Number(_deps.now ? _deps.now() : Date.now());
}

/**
 * The store options this module's sync wrappers pass: THIS module's clock as the store's `nowMs`. The
 * SQL moved into lib/mobile-auth-store.js but the clock seam did not — `configure({ now })` is
 * the one knob tests/desktop-pairing.test.js drives, so every store call below carries it. A caller may
 * still override with its own `options.nowMs`; absent one (every production caller) the store's own
 * clock would be used, which is what we must NOT silently fall back to here.
 */
function _storeClock(options = {}) {
  const supplied = Number(options && options.nowMs);
  return { ...options, nowMs: Number.isFinite(supplied) ? supplied : nowMs() };
}

function randomId(prefix, bytes = 16) {
  return `${prefix}_${crypto.randomBytes(bytes).toString('base64url')}`;
}

function hashValue(value) {
  return crypto.createHash('sha256').update(String(value || '')).digest('hex');
}

function constantTimeEqual(a, b) {
  const left = Buffer.from(String(a ?? ''), 'utf8');
  const right = Buffer.from(String(b ?? ''), 'utf8');
  if (left.length !== right.length) return false;
  return crypto.timingSafeEqual(left, right);
}

function normalizeLabel(label, fallback = 'Desktop browser') {
  const clean = String(label || '').trim().replace(/\s+/g, ' ');
  return clean ? clean.slice(0, 120) : fallback;
}

/** RFC 8628 shape: a 6-digit code shown as `123-456` for the owner to compare on the page. */
function formatCode() {
  const n = crypto.randomInt(0, 10 ** 6); // the 6-digit code space, not a model context window
  const s = String(n).padStart(6, '0');
  return `${s.slice(0, 3)}-${s.slice(3)}`;
}

function _selfInstanceId() {
  try {
    if (typeof _deps.selfInstanceId === 'function') return String(_deps.selfInstanceId() || '');
    return String(require('./instance-identity-access').getCachedInstanceId() || '');
  } catch {
    return '';
  }
}

/**
 * Resolve a machine id through the durable alias graph (`machine_id_aliases`), so an id the
 * owner pinned BEFORE a re-mint resolves to the id the machine carries NOW. Synchronous and
 * allocation-only (the continuity module's mirror is built at boot from the durable rows). An
 * unreadable graph, or an id with no alias, is returned as-is — the honest no-alias answer, never a
 * guessed successor.
 */
function _canonicalId(id) {
  const start = String(id == null ? '' : id);
  if (!start) return start;
  try {
    return String(require('./machine-identity-continuity').canonicalMachineId(start) || start);
  } catch {
    return start;
  }
}

function _coordinatorId() {
  try {
    if (typeof _deps.coordinatorId === 'function') return _canonicalId(_deps.coordinatorId());
    const view = require('./population-configuration').currentPopulationConfiguration();
    const ids = (view && view.assignment && view.assignment.coordinatorIds) || [];
    return ids.length && typeof ids[0] === 'string' ? _canonicalId(ids[0]) : '';
  } catch {
    return '';
  }
}

/**
 * Is THIS machine the coordinator (the machine that ISSUES and VERIFIES desktop tokens)?
 * An unconfigured pool (`coordinatorIds` empty — a single box, or a fleet whose
 * population assignment has not been read yet) counts as its own coordinator: the door is reachable
 * only from loopback or a PROVEN peer, and a token it mints is bound to itself as `paired_via`, so
 * nothing is widened. A configured pool answers only on `coordinatorIds[0]`.
 */
function isSelfCoordinator() {
  const self = _selfInstanceId();
  if (!self) return false;
  const coord = _coordinatorId();
  if (!coord) return true;
  // Compare through the alias graph on BOTH sides. The coordinator's assignment may still name
  // THIS machine by an id it carried before a re-mint (self aliases carry proof 'self'), and a peer
  // coordinator's stale pin resolves on its own side. No alias ⇒ the ids stay distinct and this
  // machine correctly refuses (fail closed — the door is never widened by an unproven id).
  return _canonicalId(self) === coord;
}

/** The coordinator's cached machine row, by instance id — the row that carries the LAN pin the dial
 *  verifies against. `null` when the registry has no such row (a single box, or a bare test). */
function _coordinatorRow(instanceId) {
  try {
    const rows = require('./peer-row-fetch').listMachineRows();
    const want = _canonicalId(instanceId);
    return (rows || []).find((candidate) => {
      const rowId = String(candidate && candidate.instanceId);
      return rowId === String(instanceId) || (want !== '' && _canonicalId(rowId) === want);
    }) || null;
  } catch {
    return null;
  }
}

function _coordinatorUrl(instanceId) {
  if (typeof _deps.coordinatorUrl === 'function') return String(_deps.coordinatorUrl(instanceId) || '');
  const row = _coordinatorRow(instanceId);
  return String((row && row.url) || '');
}

function _buildHeaders() {
  if (typeof _deps.buildPeerControlHeaders === 'function') return _deps.buildPeerControlHeaders();
  return require('./remote-machine-create').buildPeerControlHeaders;
}

function _fetch() {
  if (typeof _deps.fetchImpl === 'function') {
    const impl = _deps.fetchImpl();
    if (typeof impl === 'function') return impl;
  }
  // The PINNED peer transport, not the shared mesh egress proxy: a pool coordinator's row url is an
  // `https://<LAN ip>:<peer port>` with the pool's self-signed certificate, which only a pinned dial
  // can verify (lib/hub-bridge-demand.js dials the same way).
  return peerFetch;
}

/**
 * The `{ok:false, code}` a transport fault answers with. A peer-transport refusal is TYPED — its
 * `error.code` is one of the fixed `machine_*` codes lib/peer-transport.js raises via `transportError`
 * (the vocabulary lib/dial-outcome.js `PRE_WIRE_CODES` names) — and must be surfaced verbatim so the
 * page's debug log names the real reason instead of a blanket `coordinator_unreachable`. This is
 * lib/remote-machine-proxy.js#_dialFailure's rule: a `machine_*` code the transport itself raised is
 * reported as-is; a platform errno (or a bare `fetch failed`) keeps the blanket code.
 */
function _transportRefusalCode(error) {
  const code = error && typeof error.code === 'string' ? error.code : '';
  return code.startsWith('machine_') && PRE_WIRE_CODES.has(code) ? code : '';
}

/**
 * ONE signed peer POST to the coordinator. Never throws upward with a raw error — a transport or
 * credential fault is reported as `{ok:false, code}` so the caller can answer the page honestly.
 */
async function coordinatorPost(pathname, bodyObj) {
  const coordinatorId = _coordinatorId();
  if (!coordinatorId) return { ok: false, code: 'coordinator_unknown' };
  const base = _coordinatorUrl(coordinatorId);
  if (!base) return { ok: false, code: 'coordinator_unknown' };
  const payload = bodyObj === undefined ? '' : JSON.stringify(bodyObj);
  let headers = null;
  try {
    headers = _buildHeaders()(process.env, {
      instanceId: coordinatorId,
      method: 'POST',
      path: pathname,
      body: payload,
      forcePool: true,
    });
  } catch {
    headers = null;
  }
  if (!headers) return { ok: false, code: 'peer_credential_missing' };
  const fetchImpl = _fetch();
  if (typeof fetchImpl !== 'function') return { ok: false, code: 'fetch_unavailable' };
  let url = '';
  try {
    // `<name>.localhost` forward rows dial the loopback exactly as lib/hub-bridge-demand.js dials them.
    url = loopbackDialUrl(new URL(pathname, base).toString());
  } catch {
    return { ok: false, code: 'coordinator_url_invalid' };
  }
  try {
    const res = await fetchImpl(url, {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body: payload,
    }, { row: _coordinatorRow(coordinatorId) });
    const text = await res.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch { json = null; }
    if (!res.ok) return { ok: false, code: (json && json.error) || `coordinator_${res.status}` };
    return json && typeof json === 'object' ? json : { ok: false, code: 'coordinator_bad_response' };
  } catch (error) {
    return { ok: false, code: _transportRefusalCode(error) || 'coordinator_unreachable' };
  }
}

// --- the pairing store (table ctm_desktop_pairings, on the coordinator) ---------------------------
//
// The SQL now lives in lib/mobile-auth-store.js (`*DesktopPairing`), because a request-path
// write must ride the db-owner store-mutation bridge and the bridge can only replace a method on the
// store module. The four SYNCHRONOUS wrappers below keep their exact signatures (the surface
// tests/desktop-pairing.test.js drives); the `*ForRequestPath` entry points are what the HTTP doors
// call — READS through the declared read-pool op, WRITES through the bridged store methods.

function pairingFromRow(row, atMs = nowMs()) {
  return authStore.desktopPairingFromRow(row, atMs);
}

/** The owner's pending list — display fields only, never the poll secret and never the raw token. */
function listPendingPairings(db, options = {}) {
  return authStore.listPendingDesktopPairings(db, _storeClock(options));
}

function getPairing(db, id, options = {}) {
  return authStore.getDesktopPairing(db, id, _storeClock(options).nowMs);
}

function createPairing(db, options = {}) {
  return authStore.createDesktopPairing(db, _storeClock(options));
}

function decidePairing(db, id, options = {}) {
  return authStore.decideDesktopPairing(db, id, _storeClock(options));
}

function pollPairing(db, id, pollSecret, options = {}) {
  return authStore.pollDesktopPairing(db, id, pollSecret, _storeClock(options));
}

/** The verify door's read: the desktop row for `token_hash`, or null (unknown / revoked / expired / phone). */
function verifyTokenHash(db, tokenHash, options = {}) {
  return _verifyTokenHashFromRow(authStore.resolveDesktopToken(db, {
    hash: String(tokenHash || ''),
    nowMs: _storeClock(options).nowMs,
  }));
}

function _verifyTokenHashFromRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    kind: 'desktop-browser',
    paired_via_instance_id: row.paired_via_instance_id || null,
    scopes: row.scopes,
    expires_at: row.expires_at,
  };
}

// --- The REQUEST-PATH entry points (off the request zone) -----------------------------------

/**
 * READS run through the declared read-pool op (`readMobileAuthStore`), the caller's own handle only on
 * `CTM_READ_POOL_INACTIVE` — exactly `lib/mobile-auth-store.js#readPairingRequestsForRequestPath`.
 * `options` carries `{ dbModule, offthreadRead }` (see `lib/desktop-pairing-api.js#handleDesktopPairingApi`).
 */
async function listPendingPairingsForRequestPath(db, options = {}) {
  const value = await authStore.readDesktopForRequestPath({
    method: 'listPendingDesktopPairings',
    args: [{ limit: options.limit, nowMs: options.nowMs }],
    dbModule: options.dbModule,
    offthreadRead: options.offthreadRead,
    fallback: () => authStore.listPendingDesktopPairings(db, options),
  });
  return Array.isArray(value) ? value : [];
}

async function getPairingForRequestPath(db, id, options = {}) {
  return authStore.readDesktopForRequestPath({
    method: 'getDesktopPairing',
    args: [String(id || '')],
    dbModule: options.dbModule,
    offthreadRead: options.offthreadRead,
    fallback: () => authStore.getDesktopPairing(db, id),
  });
}

async function verifyTokenHashForRequestPath(db, tokenHash, options = {}) {
  const row = await authStore.readDesktopForRequestPath({
    method: 'resolveDesktopTokenReadonly',
    args: [{ hash: String(tokenHash || '') }],
    dbModule: options.dbModule,
    offthreadRead: options.offthreadRead,
    fallback: () => authStore.resolveDesktopTokenReadonly(db, { hash: String(tokenHash || '') }),
  });
  return _verifyTokenHashFromRow(row);
}

/** WRITES go through the store methods by name, which the boot bridge replaces with the off-thread
 *  dispatch (server/parts/06-run-ctm.js#_installStoreMutationBridges). That dispatch STRUCTURE-CLONES the
 *  args it hands the db-owner worker, so a store call may carry ONLY cloneable data. The caller's
 *  `options` also carries the READ seams `{ dbModule, offthreadRead }` — FUNCTIONS — so spreading it here
 *  made every write door answer `DataCloneError` on a real server. Each wrapper therefore names
 *  exactly the data fields its store method reads, and never forwards the read seams. */
async function createPairingForRequestPath(db, options = {}) {
  return authStore.createDesktopPairing(db, {
    machineLabel: options.machineLabel,
    userAgent: options.userAgent,
    pairedViaInstanceId: options.pairedViaInstanceId,
    scopes: options.scopes,
    nowMs: options.nowMs,
    ttlMs: options.ttlMs,
    presencePublicKey: options.presencePublicKey,
  });
}

async function decidePairingForRequestPath(db, id, options = {}) {
  return authStore.decideDesktopPairing(db, id, {
    approve: options.approve,
    decisionBy: options.decisionBy,
    nowMs: options.nowMs,
    approvedVia: options.approvedVia,
    enrolKey: options.enrolKey,
    enrolKeyId: options.enrolKeyId,
    enrolledBy: options.enrolledBy,
  });
}

async function pollPairingForRequestPath(db, id, pollSecret) {
  return authStore.pollDesktopPairing(db, id, pollSecret);
}

/**
 * The box-side resolver's READ half, off the request thread: the desktop row for a raw credential, or
 * null. Read-only (no sliding renewal); the caller renews through the bridged `renewDesktopToken`.
 */
async function resolveDesktopTokenForRequestPath(db, rawToken, options = {}) {
  const value = String(rawToken || '').trim();
  if (!value) return null;
  return authStore.readDesktopForRequestPath({
    method: 'resolveDesktopTokenReadonly',
    args: [{ hash: authStore.hashValue(value) }],
    dbModule: options.dbModule,
    offthreadRead: options.offthreadRead,
    fallback: () => authStore.resolveDesktopTokenReadonly(db, value),
  });
}

// --- page-machine helpers (start / complete) ------------------------------------------------------

/**
 * `start`: create (or relay-create) a request on the coordinator and keep the poll secret HERE, keyed
 * by id. Returns the display-only payload the page is allowed to see.
 */
async function startPairing(db, options = {}) {
  const machineLabel = options.machineLabel;
  const userAgent = options.userAgent;
  let created;
  if (isSelfCoordinator()) {
    created = createPairing(db, {
      machineLabel,
      userAgent,
      pairedViaInstanceId: _selfInstanceId(),
      scopes: options.scopes,
    });
  } else {
    const answer = await coordinatorPost('/api/auth/desktop-pairing', {
      machine_label: machineLabel,
      user_agent: userAgent,
    });
    if (!answer || answer.ok !== true || !answer.request) {
      return { ok: false, code: (answer && answer.code) || 'coordinator_unavailable' };
    }
    created = { request: answer.request, pollSecret: answer.poll_secret };
  }
  if (created.pollSecret) _pollSecrets.set(created.request.id, created.pollSecret);
  return {
    ok: true,
    request: {
      id: created.request.id,
      code: created.request.code,
      expires_at: created.request.expires_at,
    },
  };
}

/**
 * `complete`: poll the coordinator for a started request, and on approval insert the SAME hashed row
 * locally (paired_via = THIS machine) and hand back the raw token for the cookie. Never puts the raw
 * token in a JSON body.
 */
async function completePairing(db, id, options = {}) {
  const pollSecret = _pollSecrets.get(String(id || ''));
  if (!pollSecret) return { ok: false, code: 'pairing_unknown' };
  let result;
  if (isSelfCoordinator()) {
    result = pollPairing(db, id, pollSecret);
  } else {
    result = await coordinatorPost(`/api/auth/desktop-pairing/${encodeURIComponent(String(id))}/poll`, { poll_secret: pollSecret });
    if (!result || result.ok === false) return { ok: false, code: (result && result.code) || 'coordinator_unavailable' };
  }
  const state = String((result && result.state) || 'pending');
  if (state !== 'approved') return { ok: true, state };
  if (!result.token) {
    // Already delivered once: the cookie was set on the earlier complete; nothing more to hand out.
    _pollSecrets.delete(String(id || ''));
    return { ok: true, state: 'approved' };
  }
  const token = String(result.token);
  authStore.importDesktopDeviceRow(db, {
    id: randomId('device'),
    token_hash: hashValue(token),
    label: options.machineLabel || 'Desktop browser',
    scopes: ['read', 'respond'],
    paired_via_instance_id: _selfInstanceId(),
    created_at: nowMs(),
  });
  _pollSecrets.delete(String(id || ''));
  return { ok: true, state: 'approved', token };
}

/** `start` on a request path — every write rides the bridged store method. */
async function startPairingForRequestPath(db, options = {}) {
  const machineLabel = options.machineLabel;
  const userAgent = options.userAgent;
  // Gather the presence public key FIRST (never shows UI). A helper failure is
  // never a start failure — presence is just `available:false`.
  const presenceKey = await _presenceKeyForStart(options);
  const self = isSelfCoordinator();
  const coordinatorInstanceId = self ? _selfInstanceId() : _coordinatorId();
  let created;
  if (self) {
    created = await createPairingForRequestPath(db, {
      machineLabel,
      userAgent,
      pairedViaInstanceId: _selfInstanceId(),
      scopes: options.scopes,
      presencePublicKey: presenceKey.ok ? presenceKey.public_key : undefined,
    });
    created.request.presence_enrolled = !!(await activePresenceKeyForRequestPath(db, _selfInstanceId(), options));
  } else {
    const answer = await coordinatorPost('/api/auth/desktop-pairing', {
      machine_label: machineLabel,
      user_agent: userAgent,
      presence_public_key: presenceKey.ok ? presenceKey.public_key : undefined,
    });
    if (!answer || answer.ok !== true || !answer.request) {
      return { ok: false, code: (answer && answer.code) || 'coordinator_unavailable' };
    }
    created = { request: answer.request, pollSecret: answer.poll_secret };
  }
  if (created.pollSecret) _pollSecrets.set(created.request.id, created.pollSecret);
  // The page machine keeps the coordinator's REQUEST (id/code/created_at/expires_at) + label next to
  // the poll secret, so the presence reason text and the signed payload need no extra fetch.
  _presenceRequests.set(created.request.id, {
    id: created.request.id,
    code: created.request.code,
    created_at: created.request.created_at,
    expires_at: created.request.expires_at,
    machine_label: normalizeLabel(machineLabel || created.request.machine_label, 'Desktop browser'),
    coordinatorInstanceId,
  });
  const status = presence.presenceEnabled(options.env) ? await presence.presenceStatus() : { available: false, reason: 'disabled' };
  const enrolled = created.request.presence_enrolled === true;
  const presenceAnswer = presenceKey.ok
    ? (status.available === true
      ? { available: true, enrolled }
      : { available: false, enrolled: false, reason: status.reason || 'unavailable' })
    : { available: false, enrolled: false, reason: presenceKey.code || 'unavailable' };
  return {
    ok: true,
    request: {
      id: created.request.id,
      code: created.request.code,
      created_at: created.request.created_at,
      expires_at: created.request.expires_at,
    },
    presence: presenceAnswer,
  };
}

// --- The presence-approve path (page role + coordinator role) --------------------------------

/** The public key the page machine offers at start, or `{ok:false, code}`. Never throws. */
async function _presenceKeyForStart(options = {}) {
  if (options.presencePublicKey) return { ok: true, public_key: String(options.presencePublicKey), key_id: presence.presenceKeyIdFromSpki(options.presencePublicKey) };
  if (!presence.presenceEnabled(options.env)) return { ok: false, code: 'disabled' };
  try {
    return await presence.presencePublicKey();
  } catch (error) {
    // REPORT: a helper fault is `{ok:false}`, never a start failure.
    return { ok: false, code: (error && error.code) || 'presence_unavailable' };
  }
}

/** The active enrolled presence key for an instance — READS through the declared read-pool op. */
async function activePresenceKeyForRequestPath(db, instanceId, options = {}) {
  return authStore.readDesktopForRequestPath({
    method: 'activePresenceKey',
    args: [String(instanceId || '')],
    dbModule: options.dbModule,
    offthreadRead: options.offthreadRead,
    fallback: () => authStore.activePresenceKey(db, instanceId),
  });
}

/**
 * Revoke every ACTIVE presence key for an instance. A request-path WRITE, so it
 * rides the bridged store method (only cloneable data crosses: the instance id and the clock).
 * Returns the number revoked.
 */
async function revokePresenceKeysForRequestPath(db, instanceId, options = {}) {
  return authStore.revokePresenceKeys(db, String(instanceId || ''), Number.isFinite(options.nowMs) ? options.nowMs : nowMs());
}

/**
 * Coordinator role (also the self-coordinator's local branch): rebuild the payload from the
 * coordinator's OWN row, verify the enrolled key's signature, then decide approve with
 * `approved_via:'presence'`: nothing here trusts a "presence verified" claim.
 */
async function presenceApproveVerifyForRequestPath(db, id, proof = {}, options = {}) {
  const pairing = await getPairingForRequestPath(db, id, options);
  if (!pairing) return { ok: false, code: 'desktop_pairing_not_found', status: 404 };
  const instanceId = String(options.proofInstanceId || '');
  // Same check as poll: the proven caller's id must equal the row's paired_via, never the body.
  if (String(pairing.paired_via_instance_id || '') !== instanceId) {
    return { ok: false, code: 'peer_signature_required', status: 403 };
  }
  if (pairing.status === 'denied' || pairing.status === 'approved') return { ok: false, code: 'desktop_pairing_settled', status: 400 };
  if (pairing.status === 'expired') return { ok: false, code: 'desktop_pairing_expired', status: 400 };
  const key = await activePresenceKeyForRequestPath(db, instanceId, options);
  if (!key || String(key.key_id) !== String(proof.key_id || '')) {
    return { ok: false, code: 'presence_not_enrolled', status: 409 };
  }
  const payload = presence.buildPresencePayload({
    id: pairing.id,
    code: pairing.code,
    paired_via_instance_id: pairing.paired_via_instance_id,
    created_at: pairing.created_at,
    expires_at: pairing.expires_at,
  }, String(options.coordinatorInstanceId || ''));
  if (!presence.verifyPresenceSignature({ publicKeySpkiB64: key.public_key, payload, signatureB64: proof.signature })) {
    return { ok: false, code: 'presence_signature_invalid', status: 403 };
  }
  const decided = await decidePairingForRequestPath(db, id, {
    approve: true,
    decisionBy: 'presence',
    approvedVia: 'presence',
    dbModule: options.dbModule,
    offthreadRead: options.offthreadRead,
  });
  return { ok: true, state: 'approved', request: decided };
}

/**
 * PAGE role: run the helper ONCE (busy → 429; a cancelled prompt → 409 and a 5 s cooldown), then
 * relay `{key_id, signature}` to the coordinator — or, on a self-coordinator, verify+decide locally.
 */
async function presenceApproveLocalForRequestPath(db, id, options = {}) {
  if (!presence.presenceEnabled(options.env)) return { ok: false, code: 'presence_unavailable', status: 503 };
  const kept = _presenceRequests.get(String(id || ''));
  if (!kept) return { ok: false, code: 'desktop_pairing_not_found', status: 404 };
  const at = nowMs();
  if (_presenceBusy) return { ok: false, code: 'presence_busy', status: 429 };
  if (_presenceCooldownUntil && at < _presenceCooldownUntil) return { ok: false, code: 'presence_busy', status: 429 };
  const selfInstance = _selfInstanceId();
  const payload = presence.buildPresencePayload({
    id: kept.id,
    code: kept.code,
    paired_via_instance_id: selfInstance,
    created_at: kept.created_at,
    expires_at: kept.expires_at,
  }, kept.coordinatorInstanceId);
  // The reason names the machine and the code and never exceeds 200 chars. The CODE is the part
  // the owner compares against the page, so it is never the part a long label truncates away — the
  // label is shortened to make room for it.
  const reasonPrefix = 'approve owner access for ';
  const reasonSuffix = ` · code ${kept.code}`;
  const labelRoom = Math.max(0, PRESENCE_REASON_MAX - reasonPrefix.length - reasonSuffix.length);
  const reason = `${reasonPrefix}${String(kept.machine_label || '').slice(0, labelRoom)}${reasonSuffix}`;
  _presenceBusy = true;
  let signed;
  try {
    signed = await presence.presenceSign({ payload, reason });
  } finally {
    _presenceBusy = false;
  }
  if (!signed || signed.ok !== true) {
    if (signed && signed.code === 'cancelled') {
      _presenceCooldownUntil = nowMs() + PRESENCE_COOLDOWN_MS;
      return { ok: false, code: 'presence_cancelled', status: 409 };
    }
    return { ok: false, code: signed && signed.code === 'timeout' ? 'presence_timeout' : 'presence_unavailable', status: 503 };
  }
  if (isSelfCoordinator()) {
    return presenceApproveVerifyForRequestPath(db, id, { key_id: signed.key_id, signature: signed.signature }, {
      proofInstanceId: selfInstance,
      coordinatorInstanceId: selfInstance,
      dbModule: options.dbModule,
      offthreadRead: options.offthreadRead,
    });
  }
  const answer = await coordinatorPost(`/api/auth/desktop-pairing/${encodeURIComponent(String(id))}/presence-approve`, {
    key_id: signed.key_id,
    signature: signed.signature,
  });
  if (!answer || answer.ok !== true) return { ok: false, code: (answer && answer.code) || 'coordinator_unavailable', status: 502 };
  return { ok: true, state: 'approved', request: answer.request };
}

/** `complete` on a request path — the poll and the local import ride the bridge. */
async function completePairingForRequestPath(db, id, options = {}) {
  const pollSecret = _pollSecrets.get(String(id || ''));
  if (!pollSecret) return { ok: false, code: 'pairing_unknown' };
  let result;
  if (isSelfCoordinator()) {
    result = await pollPairingForRequestPath(db, id, pollSecret);
  } else {
    result = await coordinatorPost(`/api/auth/desktop-pairing/${encodeURIComponent(String(id))}/poll`, { poll_secret: pollSecret });
    if (!result || result.ok === false) return { ok: false, code: (result && result.code) || 'coordinator_unavailable' };
  }
  const state = String((result && result.state) || 'pending');
  if (state !== 'approved') return { ok: true, state };
  if (!result.token) {
    _pollSecrets.delete(String(id || ''));
    return { ok: true, state: 'approved' };
  }
  const token = String(result.token);
  await authStore.importDesktopDeviceRow(db, {
    id: randomId('device'),
    token_hash: hashValue(token),
    label: options.machineLabel || 'Desktop browser',
    scopes: ['read', 'respond'],
    paired_via_instance_id: _selfInstanceId(),
    created_at: nowMs(),
  });
  _pollSecrets.delete(String(id || ''));
  return { ok: true, state: 'approved', token };
}

// --- The box fallback ------------------------------------------------------------------------

/**
 * Resolve a desktop token, asking the coordinator ONCE when this machine
 * does not know the hash. A POSITIVE answer is cached as a local desktop row; a NEGATIVE one is never
 * cached. A revoked/expired row is refused. Returns the local row, or null.
 */
async function resolveDesktopTokenWithCoordinator(db, rawToken, options = {}) {
  // The local probe is a READ-ONLY read-pool op (off the request thread); a hit is the answer.
  const local = await resolveDesktopTokenForRequestPath(db, rawToken, options);
  if (local) return local;
  const hash = hashValue(rawToken);
  const answer = await coordinatorPost('/api/auth/desktop-token/verify', { token_hash: hash });
  if (!answer || answer.ok !== true || !answer.row) return null;
  // A POSITIVE answer is cached through the bridged store method. A store fault here is a real fault,
  // not a miss: it PROPAGATES rather than being folded into the same `null` an unknown token returns.
  await authStore.importDesktopDeviceRow(db, {
    ...answer.row,
    token_hash: hash,
    paired_via_instance_id: answer.row.paired_via_instance_id || null,
  });
  return resolveDesktopTokenForRequestPath(db, rawToken, options);
}

/**
 * The LOCAL half of the resolver above, SYNCHRONOUS. The box's owner gate
 * (`lib/program/owner-auth.js#ownerAuthOf`) is a SYNC predicate — the program routes and the hub's
 * forwarder both call it in the middle of a synchronous decision — so it reads the row this machine
 * ALREADY holds (the page's machine imported it at `complete`; the coordinator minted it at `decide`).
 * A machine that has never seen the hash cannot answer here; the ASYNC coordinator verify above is the
 * path that primes it. Refuses a non-desktop, revoked or expired row, exactly like the async one —
 * returns the local row, or null.
 */
function resolveDesktopTokenLocal(db, rawToken) {
  return authStore.resolveDesktopToken(db, rawToken);
}

module.exports = {
  DEFAULT_DESKTOP_PAIRING_TTL_MS,
  configure,
  _resetForTests,
  isSelfCoordinator,
  selfInstanceId: _selfInstanceId,
  coordinatorId: _coordinatorId,
  coordinatorPost,
  formatCode,
  pairingFromRow,
  listPendingPairings,
  getPairing,
  createPairing,
  decidePairing,
  pollPairing,
  verifyTokenHash,
  startPairing,
  completePairing,
  resolveDesktopTokenWithCoordinator,
  // The SYNC local read the box's owner gate uses (see the note on it above).
  resolveDesktopTokenLocal,
  hashValue,
  // The REQUEST-PATH entry points — READS through the read-pool op, WRITES through the store
  // methods the boot bridge replaces. `lib/desktop-pairing-api.js` awaits these.
  listPendingPairingsForRequestPath,
  getPairingForRequestPath,
  verifyTokenHashForRequestPath,
  resolveDesktopTokenForRequestPath,
  createPairingForRequestPath,
  decidePairingForRequestPath,
  pollPairingForRequestPath,
  startPairingForRequestPath,
  completePairingForRequestPath,
  // The presence-approve path (page role + coordinator role) and the key read.
  activePresenceKeyForRequestPath,
  revokePresenceKeysForRequestPath,
  presenceApproveVerifyForRequestPath,
  presenceApproveLocalForRequestPath,
};

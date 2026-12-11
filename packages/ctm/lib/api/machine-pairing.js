'use strict';

// The BOX side of pairing — the two routes a joining member talks to.
//
//   POST /api/machine-pairing/offers  (admin + stepUp remote)
//        -> 201 { ok, code:'XXXX-XXXX', expiresAt, candidates, lanAddress, pairingString, reach:{state,reason} }
//             `lanAddress` is the first candidate that is one of THIS machine's live LAN
//             listener urls (lib/lan-listener.js `currentLanListeners()`), else '' — so "Show a code"
//             can print the address the server chose without the client classifying any IP.
//             Candidates come from the EFFECTIVE BOUND LISTENERS (lib/api/machine-pool.js
//             `reachCandidates`), reach.state is 'candidate_available' | 'setup_required', and
//             `pairingString` is '' exactly when there is no candidate — never a copyable string
//             built from 127.0.0.1. The code itself is always returned: an already configured
//             external forward can still be typed by hand in the client's Advanced form.
//        -> 409 { error:'pairing_offer_limit' }    3 unspent offers already exist
//        -> 409 { error:'pool_member_exists' }     this box is already IN a pool with members
//
//   POST /api/machine-pairing/join    (PRE-AUTH — phase 'api-cloudflare')
//        { code, token, version, members, primary:{instanceId} }
//        -> 201 { ok, instanceId, displayName, urls }
//        -> 400 { error:'pool_token_invalid' } / 400 { error:'invalid_json' }
//        -> 409 { error:'pool_member_exists' }     this box is already somebody's member
//        -> 410 { error:'pairing_code_invalid' }   wrong / expired / already-used / burned
//        -> 429 { error:'rate_limited' }
//
//   GET  /api/machine-pairing/identity (PRE-AUTH — phase 'api-cloudflare')
//        -> 200 { ok, instanceId, displayName }    a live code is showing on this box
//        -> 404 { error:'pairing_offer_none' }     no live code — not a pairing target right now
//        -> 429 { error:'rate_limited' }
//
// WHY THE JOIN IS PRE-AUTH. The joining member does not hold this box's credential YET — the join
// request is the act that establishes it, and it carries the pool secret in the body precisely
// because there is nothing else to authenticate with. server.js dispatches phase 'api-cloudflare'
// BEFORE the /api auth wall (the same seam lib/api/microsoft-owner.js's public rows use), so this
// route never reaches lib/auth-rules.js and deliberately has NO row in HTTP_AUTH_RULES: a rule the
// dispatcher never consults is a lie in the table. Its defence is instead (a) possession of a live
// single-use code and (b) the `machine_pair` rate-limit bucket below (5/min, burst 5), keyed by
// REMOTE ADDRESS because there is no principal to key on.
//
// WHY THE IDENTITY PROBE IS PRE-AUTH TOO. Before it has paired, a member holds NO credential of
// this box, so it cannot read `/api/sync/manifest` (`sync`-scoped in lib/auth-rules.js) to find out
// whether it dialled the right machine — on a real LAN that 401s and the pair dies before it starts.
// The probe answers the smallest fact that makes a wrong address visible: "this box is showing a code
// right now", plus the name to compare against, and never a code, a token or a membership.
//
// WHAT IT NEVER DOES. Neither handler echoes, logs or persists a code or the token: the offer
// response is the ONE place a code exists in wire form (it is the box's own act of showing it to the
// operator), and the join response carries only this instance's identity and its own URLs.

const { registerApiRoutes } = require('../api-router');
// This machine's label through the ONE
// policy (machine-self), never `os.hostname()`.
const { machineOwnerName } = require('../machine-owner-label');
const { TOKEN_PREFIX } = require('../machine-pool');
const { encodePairingString, normalizeCode, joinTag, formatJoinCode } = require('../machine-pairing');
// The JOIN EFFECT, shared with
// POST /api/pool/adopt-invite. The gate stays here (a live code, the burn, the rate limit); what the
// box DOES with a redeemed join lives in lib/pool-adopt.js so both routes cannot drift apart.
const { applyPoolJoin } = require('../pool-adopt');
// The box's
// member-key LAN identity proof — the answer a peer asks for to re-learn this box's changed LAN key.
const { signLanKeyProof } = require('../peer-identity');
// The HUB-SIDE LAN
// PIN. When the hub OFFERS and the box JOINS, the box dials the hub and the hub stores a row for it —
// with no pin, so the hub's later private-LAN https dial to that box is refused
// `machine_tls_pin_missing`. `proveAndPinLanTls` proves the box's leaf with a handshake THIS process
// performs, bound to the join it just authenticated, and stores it in the ONE `lanTls` shape
// `lib/peer-transport.js` `pinFor` already enforces — see lib/machine-pin-upgrade.js.
const pinUpgrade = require('../machine-pin-upgrade');

let _deps = null;

function configure({
  db,
  pool,
  pairing,
  machineSelf,
  registry,
  selfUrls,
  readJsonRequestBody,
  sendJsonResponse,
  rateLimit,
  remoteIp,
  logError = null,
  ready = null,
  // The LAN pairing window (lib/lan-pairing-window.js) — the ONE owner of the listener's
  // lifetime on an unpooled box. Optional: a bare harness (or a boot that never assigned it) reads
  // null, which reconciles nothing and stamps no pin.
  lanPairingWindow = null,
  // The dataDir the box's member identity is loaded from (defaults to the process data dir
  // in production). Optional so a bare harness defaults to the real loader input.
  dataDir = null,
  // The private-LAN predicate TEST SEAM (the lib/peer-transport.js precedent) — a case that must
  // exercise the hub-side pin proof without dialling an off-host address passes its own predicate.
  // Production passes nothing, so the rule is `isPrivateLanHost` itself.
  isLanHost = null,
} = {}) {
  _deps = {
    db, pool, pairing, machineSelf, registry, selfUrls,
    readJsonRequestBody, sendJsonResponse, rateLimit, remoteIp, logError, ready, lanPairingWindow, dataDir,
    isLanHost,
  };
}

/** server.js injects its own (console) logger; the fallback keeps a bare harness truthful. */
function _logError(...args) {
  if (_deps && typeof _deps.logError === 'function') return _deps.logError(...args);
  console.error(...args);
}

/** The boot read's promise (server.js `_machinePoolReady`); both handlers here MUTATE the pool. */
function ready() {
  return (_deps && _deps.ready) || Promise.resolve();
}

function _send(res, status, payload) {
  if (_deps && typeof _deps.sendJsonResponse === 'function') return _deps.sendJsonResponse(res, status, payload);
  const body = JSON.stringify(payload || {});
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
}

function _pool() {
  return (_deps && _deps.pool) || require('../machine-pool').getMachinePool();
}

function _readJson(req) {
  if (_deps && typeof _deps.readJsonRequestBody === 'function') return _deps.readJsonRequestBody(req);
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw) return resolve({});
      try { resolve(JSON.parse(raw)); } catch { reject(new Error('invalid_json')); }
    });
    req.on('error', reject);
  });
}

/** This machine's own minted id — '' rather than a throw before boot has primed identity. */
function _instanceId() {
  try {
    const identity = require('../instance-identity-access').getInstanceIdentity({ required: false });
    return (identity && identity.instanceId) || '';
  } catch {
    return ''; // expected: instance identity is not ready yet (early boot / pre-initDb)
  }
}

/**
 * The operator's label for this box, read from the machine-self store (the same source the
 * manifest publishes) and, failing that, this machine's machine-self label through the ONE policy —
 * never `os.hostname()`. A pairing string with a label is what makes the operator's "which machine am I
 * looking at" check possible on the far side.
 */
function _displayName() {
  try {
    const store = _deps && _deps.machineSelf;
    const current = store && typeof store.current === 'function' ? store.current() : null;
    const name = String((current && current.displayName) || '').trim();
    if (name) return name;
  } catch {
    // expected: the machine-self cache is not configured (unit harness) — fall through to the policy
  }
  try {
    return machineOwnerName(_instanceId(), { fallback: '' });
  } catch {
    return ''; // expected: no label available — an empty label is truthful, never a failure
  }
}

/** The dial list the pairing string advertises (injected — lib/api/machine-pool.js owns it). */
function _selfUrls() {
  try {
    const urls = _deps && typeof _deps.selfUrls === 'function' ? _deps.selfUrls() : [];
    return Array.isArray(urls) ? urls.map((url) => String(url || '')).filter(Boolean) : [];
  } catch {
    return []; // expected: the URL getter is optional/unready — the operator can still type a URL
  }
}

/**
 * This machine's OWN `peer` block (its `memberKey` and relay origins), from
 * `selfRecordNow()` — the ONE owner of self facts (lib/api/machine-pool/parts/01-refuse-non.js).
 * `handleJoin` answers the JOINER with it, so the joining box stores the key that proves THIS box's
 * later signed pool calls at pairing time (`lib/api/machine-directory-pairing.js` `handleMachinesPair`
 * spreads the response's `peer` into its registry row, fill-empty-only). `null` when the peer lane is
 * off or no key exists — a block with no key describes no lane, so it is omitted, never `{}`.
 */
function _selfPeerBlock() {
  try {
    const peer = require('./machine-pool').selfRecordNow().peer;
    return peer && peer.memberKey ? peer : null;
  } catch {
    return null; // expected: an unready self record is no peer block, never a fabricated one
  }
}

/**
 * The server half: this machine's LIVE LAN listener urls, read from the one snapshot the pairing
 * window and the manifest read (lib/lan-listener.js `currentLanListeners()`). `[]` when nothing is
 * bound — a machine with the LAN listener off (`CTM_LAN_DIRECT=0`) or no pool advertises no LAN
 * address, and the offer says so rather than guessing one.
 */
function _lanListenerUrls() {
  try {
    const rows = require('../lan-listener').currentLanListeners();
    return (Array.isArray(rows) ? rows : [])
      .map((row) => String((row && row.url) || '').trim())
      .filter(Boolean);
  } catch {
    return []; // expected: no lan-listener module in a bare harness ⇒ no LAN address to advertise
  }
}

/**
 * Reconcile the LAN pairing window and read back the listener's
 * fingerprint. THE ORDER IS THE CONTRACT — handleOffers calls this BEFORE `_reach()`, because
 * `selfUrls()` lists the LAN listener's https urls first and on an unpooled box that listener only
 * exists once the window (lib/lan-pairing-window.js, whose predicate is `hasLiveOffers()`) has
 * reconciled against the offer just minted. Reading first would advertise the exact string this change
 * exists to fix: a LAN-less dial list from a machine that is about to serve one.
 *
 * The pin comes from the SAME snapshot the urls come from (the window reads them from
 * lib/lan-listener.js), so a LAN url can never be advertised without its fingerprint — and with no
 * listener bound the answer is '' , which `encodePairingString` renders as an ABSENT `f` key rather
 * than an empty one a reader could mistake for a pin.
 *
 * @returns {Promise<string>} the listener leaf's 64-hex SHA-256, or '' when nothing is bound
 */
async function _reconcileLanWindow() {
  const window = _deps && _deps.lanPairingWindow;
  if (!window || typeof window.reconcile !== 'function') return '';
  try {
    const state = await window.reconcile();
    return String((state && state.fingerprint) || '');
  } catch (error) {
    // REPORT: the code is already minted and stays usable by hand (the Advanced form can still be
    // typed into), so a bind failure is logged, never echoed and never fatal. '' then advertises no
    // pin — and, because the window failed to open, no LAN url to go with it either.
    _logError('[machine-pairing] pairing window reconcile failed:', (error && error.message) || error);
    return '';
  }
}

/**
 * The offer's `reach` truth, computed by the module that owns the listener read
 * (lib/api/machine-pool.js `reachCandidates`). An injected `reach` seam wins when present; otherwise
 * the injected `selfUrls` list IS the candidate set, and the pool module is consulted only to name
 * WHY the list is empty (`loopback_only` vs `no_bound_listener`). Never fabricated: an empty list
 * plus `setup_required` is the honest answer for a machine with nothing dialable.
 */
function _reach() {
  try {
    const injected = _deps && _deps.reach;
    if (typeof injected === 'function') {
      const raw = injected() || {};
      const candidates = (Array.isArray(raw.candidates) ? raw.candidates : []).map((url) => String(url || '')).filter(Boolean);
      return {
        candidates,
        state: raw.state === 'candidate_available' || candidates.length ? 'candidate_available' : 'setup_required',
        reason: String(raw.reason || (candidates.length ? 'bound_listener' : 'no_bound_listener')),
      };
    }
  } catch {
    // expected: an unreadable reach seam falls through to the same list the offer already carries
  }
  const candidates = _selfUrls();
  if (candidates.length) return { candidates, state: 'candidate_available', reason: 'bound_listener' };
  let reason = 'no_bound_listener';
  try {
    const computed = require('./machine-pool').reachCandidates();
    if (computed && computed.reason) reason = String(computed.reason);
  } catch {
    reason = 'no_bound_listener'; // expected: no reach reader — "not known" is the truthful reason
  }
  return { candidates: [], state: 'setup_required', reason };
}

/**
 * The pre-auth defence both 'api-cloudflare' routes share: with no principal there is nothing
 * to key a bucket on but the remote address, and the limiter is server.js's own singleton — the same
 * instance every authorised route is charged to.
 */
function _allowed(req) {
  const ip = _deps && typeof _deps.remoteIp === 'function' ? String(_deps.remoteIp(req) || '') : '';
  const decision = _deps && typeof _deps.rateLimit === 'function'
    ? _deps.rateLimit('machine_pair', ip || 'anonymous')
    : { ok: true };
  return !!(decision && decision.ok);
}

async function handleOffers(req, res) {
  const pool = _pool();
  await ready();
  // A box that already has a pool AND members is not "unpaired" — minting a code here
  // would let a second, unrelated primary adopt a machine that is already somebody's member.
  if (pool.hasPool() && pool.members().length > 0) {
    return _send(res, 409, { ok: false, error: 'pool_member_exists' });
  }
  let result = null;
  try {
    result = await _deps.pairing.createOffer();
  } catch (error) {
    // REPORT the fault to the log; never echo it to the caller. The failure path still holds the
    // offer's code (the store mints before it inserts), so a `detail` here would be the one place a
    // live code could be copied out of a response body.
    _logError('[machine-pairing] offer mint failed:', (error && error.message) || error);
    return _send(res, 500, { ok: false, error: 'pairing_offer_failed' });
  }
  if (!result || !result.ok) {
    // 409 pairing_offer_limit (3 unspent offers already exist).
    return _send(res, 409, { ok: false, error: (result && result.code) || 'pairing_offer_limit' });
  }
  // The offer is also the reach report. `candidates` and `reach` describe what this machine can
  // really be dialled on; `pairingString` exists only when there is one (a loopback-only box
  // must not hand the operator a copyable string that cannot work — the code stays usable by hand).
  //
  // Reconcile the window FIRST — the offer just minted is what opens it — so the
  // LAN listener is up by the time `_reach()` reads `selfUrls()`. The pin and the urls therefore come
  // from one listener snapshot, and an unpooled box's string leads with its LAN address.
  const fingerprint = await _reconcileLanWindow();
  const lanUrls = _lanListenerUrls();
  const reach = _reach();
  const candidates = reach.candidates;
  if (!lanUrls.length) {
    // REPORT: the box is showing a code and its window has just been reconciled, yet it has no
    // LAN url to advertise — the exact state that used to leave no trace anywhere at all (the
    // listener's own line goes to this process's stdout, and the offer looked perfectly healthy).
    // One line names what this side knows; the listener's own `[lan-listener]` line names why it
    // bound nothing. Never fatal: the code stays usable by hand (see _reconcileLanWindow).
    _logError('[machine-pairing] offer has no LAN url to advertise:', `${reach.state}:${reach.reason}`);
  }
  // The FIRST advertised candidate that is one of THIS machine's live LAN listener urls — read
  // from the same snapshot the pin and the candidate list came from, so the client renders the address
  // the server already decided on and never classifies an IP itself. '' when the machine serves no LAN
  // listener, in which case the client falls back to `candidates[0]`.
  const lanAddress = candidates.find((url) => lanUrls.includes(String(url).trim())) || '';
  const instanceId = _instanceId();
  // The 12-symbol JOIN CODE — the offer's
  // `code` plus a 4-symbol HMAC tag over this box's LAN leaf SPKI. It is ADDITIVE (every existing
  // field stays) and appears ONLY here: this route is admin + step-up and is not on the LAN
  // allowlist (lib/lan-listener.js), so a hub that can read this response is already the owner.
  // `_ownLanSpki()` reads the SAME listener snapshot `_reconcileLanWindow()` just reconciled (it ran
  // above), so the tag is over the key the LAN url really serves. No LAN listener ⇒ no spki ⇒ ''
  // (the UI then falls back to `pairingString`); the tag is NEVER written to `/identity`,
  // `/lan-key-proof` or `/join`, and never to a log line.
  const lanSpki = _ownLanSpki();
  const joinCode = lanSpki && normalizeCode(result.code).length === 8
    ? formatJoinCode(result.code, joinTag(result.code, lanSpki))
    : '';
  return _send(res, 201, {
    ok: true,
    code: result.code,
    joinCode,
    expiresAt: result.expiresAt,
    candidates,
    lanAddress,
    pairingString: candidates.length
      ? encodePairingString({ instanceId, displayName: _displayName(), urls: candidates, code: result.code, fingerprint })
      : '',
    reach: { state: reach.state, reason: reach.reason },
  });
}

/**
 * The PRE-AUTH identity probe (see the file header). A BOOLEAN, never a code: 200 while this
 * box is showing at least one live offer, 404 the moment it is not. That is what lets a member aimed
 * at the wrong address see "there is no pairing code here" instead of a 401 it cannot interpret.
 */
async function handleIdentity(req, res) {
  if (!_allowed(req)) return _send(res, 429, { ok: false, error: 'rate_limited' });
  await ready();
  let live = false;
  try {
    live = !!(await _deps.pairing.hasLiveOffers());
  } catch (error) {
    _logError('[machine-pairing] identity probe failed:', (error && error.message) || error);
    return _send(res, 500, { ok: false, error: 'pairing_identity_failed' });
  }
  if (!live) return _send(res, 404, { ok: false, error: 'pairing_offer_none' });
  return _send(res, 200, { ok: true, instanceId: _instanceId(), displayName: _displayName() });
}

// The flagged join's strict bounds, checked on the ORIGINAL values — nothing is trimmed, sliced
// or coerced into a different identity, so `" box-1"` is refused rather than normalized to `box-1`.
const JOIN_MEMBER_ID_RE = /^\S{1,160}$/;

// The LAN identity-proof route's bounds and its own rate limit.
const LAN_KEY_PROOF_NONCE_RE = /^[A-Za-z0-9_-]{43}$/; // 43-char base64url of 32 bytes
const LAN_KEY_PROOF_SPKI_RE = /^[0-9a-f]{64}$/;
const LAN_KEY_PROOF_MAX_BODY_BYTES = 1024;
const LAN_KEY_PROOF_LIMIT = 8;              // 8 requests …
const LAN_KEY_PROOF_WINDOW_MS = 60_000;     // … per minute, per remote address
const LAN_KEY_PROOF_BUCKET_MAX = 4096;      // bounded map: a flood from many addresses cannot grow it

// remote address -> `{ tokens, at }` (module state, like the join's own bucket: it dies with the
// process). A token bucket rather than a fixed window, so a burst the box can answer is not punished
// while a sustained flood is still capped at 8/min.
const _lanKeyProofBuckets = new Map();

function _lanKeyProofAllowed(address, now) {
  const key = String(address || 'anonymous');
  let bucket = _lanKeyProofBuckets.get(key);
  if (!bucket) {
    if (_lanKeyProofBuckets.size >= LAN_KEY_PROOF_BUCKET_MAX) {
      const oldest = _lanKeyProofBuckets.keys().next();
      if (!oldest.done) _lanKeyProofBuckets.delete(oldest.value);
    }
    bucket = { tokens: LAN_KEY_PROOF_LIMIT, at: now };
    _lanKeyProofBuckets.set(key, bucket);
  } else {
    const elapsed = Math.max(0, now - bucket.at);
    bucket.tokens = Math.min(LAN_KEY_PROOF_LIMIT, bucket.tokens + elapsed * (LAN_KEY_PROOF_LIMIT / LAN_KEY_PROOF_WINDOW_MS));
    bucket.at = now;
  }
  if (bucket.tokens < 1) return false;
  bucket.tokens -= 1;
  return true;
}

/** The body shape the route accepts, or null. Every field is on the ORIGINAL value — never coerced. */
function _parseLanKeyProofRequest(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const instanceId = body.instanceId;
  if (typeof instanceId !== 'string' || !instanceId.trim()) return null;
  if (typeof body.nonce !== 'string' || !LAN_KEY_PROOF_NONCE_RE.test(body.nonce)) return null;
  if (typeof body.spki !== 'string' || !LAN_KEY_PROOF_SPKI_RE.test(body.spki)) return null;
  return { instanceId: instanceId.trim(), nonce: body.nonce, spki: body.spki };
}

/**
 * This box's OWN current LAN SPKI — the key its LAN listener serves RIGHT NOW. Read from
 * lib/lan-listener.js's live snapshot (the ONE source the pairing window and the manifest read);
 * `''` when nothing is bound. The caller's claimed spki is never consulted (the proof is about
 * what THIS box serves, never about what the caller says it serves).
 */
function _ownLanSpki() {
  try {
    const rows = require('../lan-listener').currentLanListeners();
    for (const row of Array.isArray(rows) ? rows : []) {
      const spki = String((row && row.spki) || '').trim().toLowerCase();
      if (LAN_KEY_PROOF_SPKI_RE.test(spki)) return spki;
    }
  } catch {
    // expected: no lan-listener module in a bare harness ⇒ no spki to prove (a 409, never a throw)
  }
  return '';
}

/**
 * The PRE-AUTH LAN identity-proof route (see the file header).
 *
 * It answers ONE public fact — an Ed25519 signature, by THIS box's member key, over this box's own
 * instance id, the caller's nonce and the LAN SPKI this box really serves. It carries no secret, so
 * it is unauthenticated by design; its defence is the module-scope token bucket below (keyed by
 * remote address, like the join's own limiter). It NEVER echoes the caller's `spki` claim.
 */
async function handleLanKeyProof(req, res) {
  const address = _deps && typeof _deps.remoteIp === 'function' ? String(_deps.remoteIp(req) || '') : '';
  if (!_lanKeyProofAllowed(address, Date.now())) return _send(res, 429, { ok: false, code: 'lan_key_proof_rate_limited' });
  // A 1 KiB cap on the declared body first (a bigger claim is refused before it is read), then the
  // exact shape — both are the same 400 a malformed proof gets.
  const declared = Number((req && req.headers && req.headers['content-length']) || 0);
  if (Number.isFinite(declared) && declared > LAN_KEY_PROOF_MAX_BODY_BYTES) {
    return _send(res, 400, { ok: false, code: 'lan_key_proof_bad_request' });
  }
  let body = null;
  try {
    body = await _readJson(req);
  } catch {
    return _send(res, 400, { ok: false, code: 'lan_key_proof_bad_request' });
  }
  const parsed = _parseLanKeyProofRequest(body);
  if (!parsed) return _send(res, 400, { ok: false, code: 'lan_key_proof_bad_request' });
  const self = _instanceId();
  if (!self || parsed.instanceId !== self) return _send(res, 409, { ok: false, code: 'lan_key_proof_wrong_instance' });
  const spki = _ownLanSpki();
  if (!spki) return _send(res, 409, { ok: false, code: 'lan_key_proof_no_listener' });
  let proof = null;
  try {
    proof = signLanKeyProof({ instanceId: self, nonce: parsed.nonce, spki }, { dataDir: _deps && _deps.dataDir });
  } catch (error) {
    // REPORT: this box has a listener but no usable member key — a fault to log, never to echo.
    _logError('[machine-pairing] lan key proof sign failed:', (error && error.message) || error);
    return _send(res, 500, { ok: false, code: 'lan_key_proof_failed' });
  }
  // The proof object IS the body: { v, instanceId, nonce, spki, signedAt, signature }.
  return _send(res, 200, proof);
}

const MAX_JOIN_MEMBERS = 4;
const MAX_JOIN_MEMBER_URLS = 3;
const MAX_JOIN_MEMBER_URL_LENGTH = 1000;

function isBoundedJoinMembers(members) {
  if (!Array.isArray(members) || members.length > MAX_JOIN_MEMBERS) return false;
  const seen = new Set();
  for (const member of members) {
    if (!member || typeof member !== 'object' || Array.isArray(member)) return false;
    const instanceId = member.instanceId;
    if (typeof instanceId !== 'string' || !JOIN_MEMBER_ID_RE.test(instanceId) || seen.has(instanceId)) return false;
    seen.add(instanceId);
    const urls = member.urls;
    if (!Array.isArray(urls) || !urls.length || urls.length > MAX_JOIN_MEMBER_URLS) return false;
    for (const url of urls) {
      if (typeof url !== 'string' || !url || url.length > MAX_JOIN_MEMBER_URL_LENGTH) return false;
    }
  }
  return true;
}

/**
 * The HUB-side LAN pin.
 *
 * In the hub-offers/box-joins direction the box dials THIS machine, so the join receiver is the only
 * node that can PROVE the box's leaf: it runs `pinUpgrade.proveJoinSourceLanPin` (the shared
 * body-reading seam, also used by the adopt-invite path), a bare-TLS read of the box's own
 * advertised private-LAN `https` url, bound to the join transaction this process just authenticated
 * with the single-use code. The proven fingerprint (never a field the box sent) is stored as
 * `lanTls {fingerprint, spki?, urls:[boxUrl]}` — the ONE shape `pinFor` enforces — so the hub's
 * later dials to the box are pinned instead of refused `machine_tls_pin_missing`.
 *
 * NEVER CUTS OFF. The joiner is named by `primary.instanceId` (the source entry `buildJoinMembers`
 * pushes first), falling back to `members[0]`. A row that already holds a pin is left untouched; a
 * failed proof (an off-LAN or plain-http url, an unreachable box) writes nothing and only logs a
 * reason. The join itself has already succeeded and is never undone by this step.
 *
 * @returns {Promise<void>} never throws
 */
async function _proveJoinerLanPin(body) {
  // The body-reading rule (whose row, which declaration) lives in lib/machine-pin-upgrade.js
  // `proveJoinSourceLanPin`, shared verbatim with the adopt-invite path so the two join receivers
  // can never drift. The EXPECTED pin is the joiner's OWN declaration off its self entry — the
  // entry that arrived in the request authenticated by the single-use code this hub minted.
  await pinUpgrade.proveJoinSourceLanPin(body, {
    db: _deps.db,
    isLanHost: _deps.isLanHost,
    registry: _deps.registry,
    log: _logError,
  });
}

async function handleJoin(req, res) {
  // PRE-AUTH: there is no principal, so the bucket is keyed by remote address (see _allowed).
  if (!_allowed(req)) return _send(res, 429, { ok: false, error: 'rate_limited' });

  let body = null;
  try {
    body = await _readJson(req);
  } catch {
    return _send(res, 400, { ok: false, error: 'invalid_json' });
  }
  const token = String((body && body.token) || '').trim();
  if (!token.startsWith(TOKEN_PREFIX)) return _send(res, 400, { ok: false, error: 'pool_token_invalid' });

  await ready();
  const pool = _pool();
  // A box that already belongs to somebody must not be adoptable by a second, unrelated primary
  // that happens to hold a code minted earlier (or to have brute-forced one). Same predicate as
  // handleOffers, on the join side — and checked BEFORE the redeem so the attempt cannot spend a code.
  if (pool.hasPool() && pool.members().length > 0) {
    return _send(res, 409, { ok: false, error: 'pool_member_exists' });
  }
  // The BOUNDED join. A source
  // that marks `populationProtocol: 1` promises a bounded members set — at most four entries, each an
  // ORIGINAL strict id (<= 160 chars, no whitespace) with at most three original URLs of at most 1000
  // chars. The check happens BEFORE the redeem, so a malformed payload spends NO code and adopts
  // nothing. An UNFLAGGED (legacy) join keeps the old shape: a legacy peer is still accepted.
  if (body && body.populationProtocol !== undefined && body.populationProtocol !== null) {
    const flagged = Number(body.populationProtocol) === 1;
    if (!flagged) return _send(res, 400, { ok: false, error: 'population_members_invalid' });
    if (!isBoundedJoinMembers(body.members)) return _send(res, 400, { ok: false, error: 'population_members_invalid' });
  }
  const identity = _instanceId();
  // Ordering: verify the code (hash compare) and burn it BEFORE the pool is touched, so a
  // replay of an already-consumed code can never reach adopt().
  const redeemed = await _deps.pairing.redeem(body && body.code, { by: identity });
  if (!redeemed || !redeemed.ok) return _send(res, 410, { ok: false, error: 'pairing_code_invalid' });

  // The EFFECT of a join — this box stores the token, the roster version and the
  // membership set, and rewrites exactly the registry rows it is allowed to remove — lives in
  // lib/pool-adopt.js, because POST /api/pool/adopt-invite performs the same act behind a different
  // gate. The shape rules the extraction must keep are stated there:
  //   - the POOL store holds instanceIds (the per-target credential rule),
  //   - the REGISTRY takes the roster ENTRIES (db.replaceRosterMachines writes `url`/`urls_json` from
  //     each entry's dial list and SKIPS an entry with no URL). Handing it bare ids writes no row at
  //     all, which is how the membership silently failed to land: the box would answer 201 and then
  //     list nobody.
  await applyPoolJoin(
    { token, version: body && body.version, members: body && body.members, primary: body && body.primary },
    { pool, db: _deps.db, registry: _deps.registry, selfInstanceId: identity },
  );
  // This box is somebody's member now, so every code that is still live dies here. Without it, a
  // second primary holding an offer minted before this join could adopt the same box with the same
  // code-less flow and take the pool secret with it. Best-effort after the fact: the adopt already
  // succeeded and is what the caller was promised, so a burn failure is reported, never fatal.
  try {
    await _deps.pairing.burnAll();
  } catch (error) {
    _logError('[machine-pairing] burning the remaining offers after a join failed:', (error && error.message) || error);
  }
  // The box dialled US with a code only this machine minted, so this process is the one
  // node that can PROVE the box's LAN leaf. Prove it with our own handshake and pin its row, so the
  // hub's later private-LAN dials are pinned rather than refused `machine_tls_pin_missing`. Best-effort:
  // the join has already succeeded and is never undone by a proof that fails.
  await _proveJoinerLanPin(body);
  // The token is deliberately NOT echoed — the caller already has it, and a response body is the
  // easiest place for a secret to end up in a log or a proxy trace.
  // Our OWN `peer` block rides the same reply, so the joiner stores the key that proves
  // these later signed pool calls at pairing time — omitted (never `{}`) when we have no key.
  const selfPeer = _selfPeerBlock();
  return _send(res, 201, { ok: true, instanceId: identity, displayName: _displayName(), urls: _selfUrls(), ...(selfPeer ? { peer: selfPeer } : {}) });
}

function register() {
  registerApiRoutes('machine-pairing', [
    { method: 'POST', path: '/api/machine-pairing/offers', handler: (req, res) => handleOffers(req, res) },
    // PRE-AUTH: dispatched before server.js's auth wall, so it carries no auth-rules row.
    { phase: 'api-cloudflare', method: 'POST', path: '/api/machine-pairing/join', handler: (req, res) => handleJoin(req, res) },
    // PRE-AUTH: same phase, same reason — an unpaired member holds no credential here.
    { phase: 'api-cloudflare', method: 'GET', path: '/api/machine-pairing/identity', handler: (req, res) => handleIdentity(req, res) },
    // PRE-AUTH: the LAN identity proof — answered before pairing completes, and its
    // answer is only a signature over public values (this box's own id, the caller's nonce, this
    // box's LAN SPKI), so it carries no credential to check.
    { phase: 'api-cloudflare', method: 'POST', path: '/api/machine-pairing/lan-key-proof', handler: (req, res) => handleLanKeyProof(req, res) },
  ]);
}

module.exports = { configure, register, ready, handleOffers, handleJoin, handleIdentity, handleLanKeyProof };

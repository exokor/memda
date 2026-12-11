'use strict';

// The HTTP doors of the
// desktop-browser owner credential, moved here VERBATIM from lib/mobile-auth-api.js (which was over its
// 969-line file-size baseline; no ceiling was raised, no behaviour changed). The pairing STORE and the
// signed peer transport live in lib/desktop-pairing.js; lib/mobile-auth-api.js dispatches to
// `handleDesktopPairingApi` below as its first branch.
//
// The desktop-browser owner credential: the COORDINATOR issues (create/approve/poll) and verifies
// (desktop-token/verify); EVERY machine's own loopback page starts and completes a pairing. No route
// here trusts loopback, fetch metadata, or the mere fact of being relayed, and none involves
// WebAuthn.

const authStore = require('./mobile-auth-store');
const desktopPairing = require('./desktop-pairing');
const presenceHelper = require('./presence-helper');
const machineSelf = require('./machine-self');
const { isVerifiedOwner } = require('./owner-policy');
const { MACHINE_POOL_SOURCE } = require('./relay-peer-sources');
// The loopback auto-claim and the two
// cookie helpers it needs. `desktopCookie`/`requestIsHttps` MOVED there (their original home was this
// file) to break the dispatcher↔claim require cycle — this module requires the claim, so the claim
// cannot require this module back. They are re-exported below unchanged for every existing importer.
const { claimLocalBrowser, desktopCookie, requestIsHttps } = require('./desktop-browser-claim');

// The JSON read/write + https helpers live here (moved out of lib/mobile-auth-api.js so that file drops
// back under its baseline) and are imported by it. Each HTTP module in this repo carries its own small
// copies (lib/ctm-session-context-api.js, lib/feedback-api.js, ...); this pair is the desktop-pairing
// one.
function readJsonBody(req, limit = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let bytes = 0;
    req.on('data', (chunk) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
      bytes += buf.length;
      if (bytes > limit) {
        reject(new Error('body_too_large'));
        try { req.destroy(); } catch { /* expected: an already-destroyed request ignores a second destroy */ }
        return;
      }
      chunks.push(buf);
    });
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      try { resolve(body ? JSON.parse(body) : {}); }
      catch { reject(new Error('bad_json')); }
    });
    req.on('error', reject);
  });
}

function sendJson(res, status, payload, headers = {}) {
  res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
  res.end(JSON.stringify(payload));
}

function errorJson(res, status, code, message) {
  sendJson(res, status, { ok: false, error: code, message: message || code });
}

// `desktopCookie` and `requestIsHttps` are defined in lib/desktop-browser-claim.js (their original
// home was here) and imported at the top of this file, so there is ONE definition and no require cycle.

/**
 * The OWNER-PROOF predicate for the desktop pairing decisions. Only a paired PHONE
 * device token (non-loopback, kind 'phone') or a signed-in owner session may approve or list a
 * browser pairing. Loopback, the runtime bearer, the machine-pool bearer and a desktop token are all
 * refused — so a page on the box can never approve its own pairing, and no WebAuthn ceremony
 * is involved anywhere.
 */
function isOwnerProvenCaller(auth) {
  if (!auth || auth.authenticated !== true) return false;
  if (isVerifiedOwner(auth)) return true;
  if (auth.source !== 'device-token' || auth.isLoopback === true) return false;
  if (!auth.deviceId) return false;
  return String((auth.device && auth.device.kind) || 'phone') === 'phone';
}

/**
 * Who may ask the COORDINATOR to open/read a browser pairing — a PROVEN machine-pool
 * peer relaying for its page, or the coordinator's own loopback page. Never the mere fact that a call
 * arrived over the pool, and never fetch metadata.
 */
function isProvenPeerOrLoopback(auth) {
  if (!auth || auth.authenticated !== true) return false;
  if (auth.isLoopback === true) return true;
  // narrow: only a PROVEN pool-machine peer (plus the coordinator's own loopback), never
  // sync-peer-token or pool-uplink — compared against the shared MACHINE_POOL_SOURCE, not a wider set.
  return auth.source === MACHINE_POOL_SOURCE && auth.proven === true && !!auth.provenInstanceId;
}

/** Display fields only: never the poll secret, and never the raw token. */
function publicDesktopPairing(pairing) {
  if (!pairing) return null;
  return {
    id: pairing.id,
    code: pairing.code,
    machine_label: pairing.machine_label,
    paired_via_instance_id: pairing.paired_via_instance_id,
    status: pairing.status,
    created_at: pairing.created_at,
    expires_at: pairing.expires_at,
  };
}

function requireCoordinator(res) {
  if (desktopPairing.isSelfCoordinator()) return true;
  errorJson(res, 409, 'coordinator_required', 'Browser pairing is issued and verified by the pool coordinator.');
  return false;
}

/** Coordinator door: open a pairing request for a PROVEN peer's (or its own loopback) page. */
async function desktopPairingCreate(req, res, db, auth, opts = {}) {
  if (!requireCoordinator(res)) return;
  if (!isProvenPeerOrLoopback(auth)) {
    errorJson(res, 403, 'peer_signature_required', 'A browser pairing must be opened by a signed pool machine.');
    return;
  }
  const body = await readJsonBody(req, 64 * 1024);
  const machineLabel = body.machine_label || body.label || '';
  // `paired_via` comes from the SIGNATURE, never from the body — there is deliberately no body
  // field that could name another machine, and a body that tries is ignored.
  const pairedVia = auth.isLoopback === true
    ? desktopPairing.selfInstanceId()
    : String(auth.provenInstanceId);
  // The page machine's optional presence public key. Validated HERE (P-256 SPKI, ≤ 200
  // chars); an invalid or oversized value is ignored and logged, never stored and never a failure.
  const presencePublicKey = presenceHelper.normalizePresencePublicKey(body.presence_public_key);
  if (body.presence_public_key && !presencePublicKey) logInvalidPresenceKey(body.presence_public_key);
  const created = await desktopPairing.createPairingForRequestPath(db, {
    machineLabel,
    userAgent: req.headers?.['user-agent'] || '',
    pairedViaInstanceId: pairedVia,
    presencePublicKey: presencePublicKey || undefined,
    dbModule: opts.dbModule,
    offthreadRead: opts.offthreadRead,
  });
  // `presence_enrolled` is an ACTIVE key for THIS row's paired_via — the phone path needs
  // it to decide whether a presence approval is even possible, and the push is sent only when it
  // is false.
  const enrolled = !!(await desktopPairing.activePresenceKeyForRequestPath(db, pairedVia, opts));
  const request = { ...created.request, presence_enrolled: enrolled };
  // The poll secret goes ONLY to the proven machine that relayed the create — it is what proves a
  // later poll is that same machine. It is never handed to a browser.
  sendJson(res, 200, { ok: true, request, poll_secret: created.pollSecret }, noStore());
  // ONE push when presence cannot approve (no enrolled key). Awaited so the door's
  // answer reflects a delivered push, but a push fault never fails the create (the request still exists).
  // The label is the create body's, carried beside — never added to — the wire `request` shape.
  await maybePushDesktopPairing({ ...request, machine_label: machineLabel }, opts);
}

/** Report an ignored `presence_public_key` once, without ever echoing the raw value. */
function logInvalidPresenceKey(raw) {
  try {
    if (typeof console !== 'undefined' && typeof console.warn === 'function') {
      console.warn(`[desktop-pairing] ignoring presence_public_key: not a P-256 SPKI (len ${String(raw || '').length})`);
    }
  } catch {
    // expected: a missing console is not a reason to fail a pairing create.
  }
}

/**
 * Send exactly ONE Web Push for a NON-enrolled pairing request, when
 * `CTM_DESKTOP_PAIRING_PUSH` is on. The dispatcher is the process's shared instance (the one holding
 * the device subscriptions), and tests inject their own through `opts.notifyDesktopPairing` — no real
 * network in tests. Never throws: a push fault is reported, never a create failure.
 */
async function maybePushDesktopPairing(request, opts = {}) {
  if (request && request.presence_enrolled === true) return { skipped: 'enrolled' };
  if (typeof opts.notifyDesktopPairing === 'function') {
    try { return await opts.notifyDesktopPairing(request); } catch (error) { return { ok: false, error: (error && error.message) || 'push_failed' }; }
  }
  if (!presenceHelper.pairingPushEnabled(opts.env)) return { skipped: 'flag_off' };
  let dispatcher = null;
  try {
    dispatcher = require('./mobile-notification-dispatcher').getSharedMobileNotificationDispatcher();
  } catch {
    dispatcher = null; // REPORT: a process without a dispatcher (a bare unit test, a CLI) pushes nothing
  }
  if (!dispatcher || typeof dispatcher.notifyDesktopPairing !== 'function') return { skipped: 'no_dispatcher' };
  try {
    return await dispatcher.notifyDesktopPairing({
      pairingId: request && request.id,
      machineLabel: request && request.machine_label,
      code: request && request.code,
    });
  } catch (error) {
    // REPORT: a push fault must never fail the create door — the pairing request is already durable.
    if (typeof console !== 'undefined' && typeof console.warn === 'function') {
      console.warn(`[desktop-pairing] push failed: ${(error && error.message) || 'unknown'}`);
    }
    return { ok: false, error: (error && error.message) || 'push_failed' };
  }
}

/** Coordinator door: the owner's pending list (owner-proven caller only). */
async function desktopPairingPending(res, db, auth, opts = {}) {
  if (!requireCoordinator(res)) return;
  if (!isOwnerProvenCaller(auth)) {
    errorJson(res, 403, 'owner_session_required', 'Approve a browser pairing from your paired phone.');
    return;
  }
  const rows = await desktopPairing.listPendingPairingsForRequestPath(db, {
    dbModule: opts.dbModule,
    offthreadRead: opts.offthreadRead,
  });
  sendJson(res, 200, { ok: true, requests: rows.map(publicDesktopPairing) }, noStore());
}

/** Coordinator door: approve/deny a pending pairing (owner-proven caller only). */
async function desktopPairingDecide(res, db, auth, pairingId, approve, opts = {}) {
  if (!requireCoordinator(res)) return;
  if (!isOwnerProvenCaller(auth)) {
    errorJson(res, 403, 'owner_session_required', 'Approve a browser pairing from your paired phone.');
    return;
  }
  // The owner-proven approve is the ONE place a presence key is enrolled. Which
  // proof settled the row is recorded verbatim ('phone' vs 'owner-session'), and only THIS path sets
  // `enrolKey` — the presence door's own approval never re-enrols (the row is already approved there).
  const viaPhone = auth.source === 'device-token';
  const approvedVia = viaPhone ? 'phone' : 'owner-session';
  try {
    const pairing = await desktopPairing.decidePairingForRequestPath(db, pairingId, {
      approve,
      decisionBy: auth.deviceId || 'owner',
      approvedVia,
      // Enrol only on an APPROVE (a deny changes nothing) and only from an owner-proven caller — which
      // this door already required above.
      enrolKey: approve === true,
      enrolledBy: viaPhone ? `phone:${auth.deviceId || 'unknown'}` : 'owner-session',
      dbModule: opts.dbModule,
      offthreadRead: opts.offthreadRead,
    });
    sendJson(res, 200, { ok: true, request: publicDesktopPairing(pairing) }, noStore());
  } catch (err) {
    const code = (err && err.message) || 'desktop_pairing_error';
    errorJson(res, code === 'desktop_pairing_not_found' ? 404 : 400, code);
  }
}

/** Coordinator door: the relayed page polls — the SAME proven machine that created it. */
async function desktopPairingPoll(req, res, db, auth, pairingId, opts = {}) {
  if (!requireCoordinator(res)) return;
  if (!isProvenPeerOrLoopback(auth)) {
    errorJson(res, 403, 'peer_signature_required', 'Only the machine that opened this pairing may poll it.');
    return;
  }
  const body = await readJsonBody(req, 64 * 1024);
  const pairing = await desktopPairing.getPairingForRequestPath(db, pairingId, {
    dbModule: opts.dbModule,
    offthreadRead: opts.offthreadRead,
  });
  if (!pairing) {
    errorJson(res, 404, 'desktop_pairing_not_found');
    return;
  }
  const proofInstanceId = auth.isLoopback === true ? desktopPairing.selfInstanceId() : String(auth.provenInstanceId);
  if (String(pairing.paired_via_instance_id || '') !== proofInstanceId) {
    // Another pool member may not read this pairing, and the refusal never discloses whether the id
    // exists.
    errorJson(res, 403, 'peer_signature_required');
    return;
  }
  const result = await desktopPairing.pollPairingForRequestPath(db, pairingId, body.poll_secret, {
    dbModule: opts.dbModule,
    offthreadRead: opts.offthreadRead,
  });
  if (result.state === 'not_found') {
    errorJson(res, 404, 'desktop_pairing_not_found');
    return;
  }
  sendJson(res, 200, result.token ? { ok: true, state: result.state, token: result.token } : { ok: true, state: result.state }, noStore());
}

/** Every machine: the page's loopback start door. */
async function desktopPairingStart(req, res, db, auth, opts = {}) {
  if (auth?.isLoopback !== true) {
    errorJson(res, 403, 'loopback_only', 'Start this pairing on the machine you are pairing.');
    return;
  }
  const body = await readJsonBody(req, 16 * 1024);
  const started = await desktopPairing.startPairingForRequestPath(db, {
    machineLabel: body.machine_label || body.label || '',
    userAgent: req.headers?.['user-agent'] || '',
    dbModule: opts.dbModule,
    offthreadRead: opts.offthreadRead,
    env: opts.env,
  });
  if (!started.ok) {
    errorJson(res, 502, started.code || 'coordinator_unavailable');
    return;
  }
  // The page learns whether presence can approve this pairing (`available`) and whether
  // a key is already enrolled for this machine (`enrolled`). A helper failure never fails start —
  // `presence.available:false` is the whole answer.
  // The page is also told who will approve — a COUNT of live phone approvers on the
  // approving machine and that machine's display name. No device ids, no secrets. On a machine that is
  // not the pool coordinator the approve side is a different box whose phone set is not readable here,
  // so both fields are reported as unknown (null) rather than guessed.
  sendJson(res, 200, { ok: true, request: started.request, presence: started.presence, approver: await desktopPairingApprover(db, opts) }, noStore());
}

/** Live phone approvers on the machine that owns `db` — non-revoked, non-expired, `kind='phone'`.
 *  A REQUEST path runs the count through the declared read-pool op `readMobileAuthStore` (off the
 *  request thread); the caller's own handle is used only when no pool was ever started. Returns an
 *  integer count, or null when the auth schema is not present (unknown, distinct from zero). */
async function countLivePhoneApproversForRequestPath(db, options = {}) {
  return authStore.readDesktopForRequestPath({
    method: 'countLivePhoneApprovers',
    args: [],
    dbModule: options.dbModule,
    offthreadRead: options.offthreadRead,
    fallback: () => authStore.countLivePhoneApprovers(db),
  });
}

/**
 * What the pair page may honestly say about the approving machine. Only the coordinator
 * issues/verifies browser pairings, so only on the coordinator is the phone set readable here; anywhere
 * else the coordinator is a different machine and both fields are unknown (null). `coordinator` is the
 * coordinator's display name, falling back to its instance id, or null when neither is known. Count
 * only — never a device id or a token.
 */
async function desktopPairingApprover(db, options = {}) {
  if (!desktopPairing.isSelfCoordinator()) return { phones_live: null, coordinator: null };
  const name = String((machineSelf.current() || {}).displayName || '').trim();
  // The coordinator's name through the ONE policy — never its raw instance id (null when unnamed).
  const coordinator = name || require('./machine-owner-label').machineOwnerName(desktopPairing.coordinatorId(), { fallback: '' }) || null;
  return { phones_live: await countLivePhoneApproversForRequestPath(db, options), coordinator: coordinator };
}


/** Every machine: the page's loopback complete door — sets the HttpOnly cookie, never a JSON token. */
async function desktopPairingComplete(req, res, db, auth, pairingId, opts = {}) {
  if (auth?.isLoopback !== true) {
    errorJson(res, 403, 'loopback_only', 'Finish this pairing on the machine you are pairing.');
    return;
  }
  const body = await readJsonBody(req, 16 * 1024);
  const result = await desktopPairing.completePairingForRequestPath(db, pairingId, {
    machineLabel: body.machine_label || '',
    dbModule: opts.dbModule,
    offthreadRead: opts.offthreadRead,
  });
  if (!result.ok) {
    errorJson(res, result.code === 'pairing_unknown' ? 404 : 502, result.code || 'coordinator_unavailable');
    return;
  }
  if (!result.token) {
    sendJson(res, 200, { ok: true, state: result.state }, noStore());
    return;
  }
  sendJson(res, 200, { ok: true, state: result.state }, {
    ...noStore(),
    'Set-Cookie': desktopCookie(result.token, requestIsHttps(req)),
  });
}

/** Coordinator door: the box fallback's verify read (proven pool machine only). */
async function desktopTokenVerify(req, res, db, auth, opts = {}) {
  if (!requireCoordinator(res)) return;
  // narrow: only a PROVEN pool-machine box may verify a browser token, compared against the
  // shared MACHINE_POOL_SOURCE rather than the wider machine-principal set.
  if (!(auth && auth.source === MACHINE_POOL_SOURCE && auth.proven === true)) {
    errorJson(res, 403, 'peer_signature_required', 'Only a signed pool machine may verify a browser token.');
    return;
  }
  const body = await readJsonBody(req, 16 * 1024);
  const row = await desktopPairing.verifyTokenHashForRequestPath(db, body.token_hash, {
    dbModule: opts.dbModule,
    offthreadRead: opts.offthreadRead,
  });
  sendJson(res, 200, row ? { ok: true, row } : { ok: false }, noStore());
}

/**
 * `POST /api/auth/desktop-pairing/:id/presence-approve`, ONE path and TWO
 * roles — the handler, not the rule row, splits them.
 *
 *   * a LOOPBACK caller is the PAGE role: it runs the enclave helper ONCE on this machine (the page's
 *     box), then relays the signature to the coordinator — or, on a self-coordinator, verifies the
 *     signature it just produced directly. A loopback caller's BODY is never read: the page always
 *     signs for itself, so a page can never forward someone else's signature.
 *   * a PROVEN POOL PEER is the COORDINATOR role: the body carries `{key_id, signature}`, verified
 *     against the ROW's paired_via (exactly like poll), never against anything the caller says.
 *
 * The rule row (`admin`, mutation, `peerControl`) admits both classes; the role split lives HERE.
 */
async function desktopPairingPresenceApprove(req, res, db, auth, pairingId, opts = {}) {
  const id = String(pairingId || '');
  // PAGE role — loopback only: presence off answers 503 (the module's own gate).
  if (auth?.isLoopback === true) {
    const result = await desktopPairing.presenceApproveLocalForRequestPath(db, id, opts);
    if (!result || result.ok !== true) {
      errorJson(res, (result && result.status) || 503, (result && result.code) || 'presence_unavailable');
      return;
    }
    sendJson(res, 200, { ok: true, state: result.state || 'approved' }, noStore());
    return;
  }
  if (!isProvenPeerOrLoopback(auth)) {
    errorJson(res, 403, 'peer_signature_required', 'Approve a browser pairing from its own machine or the coordinator.');
    return;
  }
  if (!requireCoordinator(res)) return;
  // COORDINATOR role — rebuild the payload from the ROW and verify the enrolled key's signature.
  const body = await readJsonBody(req, 16 * 1024);
  const result = await desktopPairing.presenceApproveVerifyForRequestPath(db, id, {
    key_id: body.key_id,
    signature: body.signature,
  }, {
    proofInstanceId: String(auth.provenInstanceId || ''),
    coordinatorInstanceId: desktopPairing.selfInstanceId(),
    dbModule: opts.dbModule,
    offthreadRead: opts.offthreadRead,
  });
  if (!result || result.ok !== true) {
    errorJson(res, (result && result.status) || 400, (result && result.code) || 'presence_signature_invalid');
    return;
  }
  sendJson(res, 200, { ok: true, request: publicDesktopPairing(result.request) }, noStore());
}

/**
 * `POST /api/auth/desktop-presence-keys/:instance/revoke` — coordinator only, and
 * only an owner-proven caller (a paired phone or a signed-in owner session). Revokes every ACTIVE
 * presence key for the instance; a desktop cookie, loopback, the pool bearer and the runtime bearer are
 * all refused, so a page can never revoke the very gate that would admit it.
 */
async function desktopPresenceRevoke(res, db, auth, instanceId, opts = {}) {
  if (!requireCoordinator(res)) return;
  if (!isOwnerProvenCaller(auth)) {
    errorJson(res, 403, 'owner_session_required', 'Revoke a presence key from your paired phone.');
    return;
  }
  const revoked = await desktopPairing.revokePresenceKeysForRequestPath(db, instanceId, opts);
  sendJson(res, 200, { ok: true, revoked }, noStore());
}

function noStore() {
  return { 'Cache-Control': 'no-store, no-transform' };
}

/**
 * The loopback AUTO-CLAIM door. The
 * proof IS the authorization — the row's auth-rules entry is `loopbackOnly` and nothing more — so the
 * handler does NOT re-check loopback: `claimLocalBrowser` attributes the peer itself and refuses with a
 * reason when it is not the owner's browser. 200 with `claimed`, or 403 `local_browser_unproven`.
 *
 * A successful claim sets the HttpOnly cookie via `res.setHeader` INSIDE claimLocalBrowser; the
 * sendJson below merges its own headers with it, so the Set-Cookie survives onto the JSON response.
 */
async function desktopBrowserClaim(req, res, opts = {}) {
  const result = await claimLocalBrowser(req, res, {
    db: opts.db,
    dbModule: opts.dbModule,
    offthreadRead: opts.offthreadRead,
  });
  if (result.claimed || result.reason === 'already_claimed') {
    sendJson(res, 200, {
      ok: true,
      claimed: !!result.claimed,
      ...(result.reason ? { reason: result.reason } : {}),
    }, noStore());
    return;
  }
  sendJson(res, 403, { ok: false, code: 'local_browser_unproven', reason: result.reason || 'local_browser_unproven' }, noStore());
}

/**
 * The desktop-pairing doors, dispatched from lib/mobile-auth-api.js's `handleMobileAuthApi` as its
 * first branch (so the parent stays under its own-line budget). Returns true when it handled the
 * request (including a refusal it wrote), false when the path is not one of its doors.
 */
async function handleDesktopPairingApi(req, res, url, ctx = {}) {
  const db = ctx.db;
  const auth = ctx.auth;
  const opts = { dbModule: ctx.dbModule, offthreadRead: ctx.offthreadRead, notifyDesktopPairing: ctx.notifyDesktopPairing, env: ctx.env };
  if (!db) return false;

  // The loopback auto-claim door — placed beside the pairing doors it replaces for a local
  // browser (no code, no phone; the proof is the authorization).
  if (url.pathname === '/api/auth/desktop-browser/claim' && req.method === 'POST') {
    await desktopBrowserClaim(req, res, { ...opts, db });
    return true;
  }

  // The desktop-browser owner credential doors (see the handler block above).
  if (url.pathname === '/api/auth/desktop-pairing' && req.method === 'POST') {
    await desktopPairingCreate(req, res, db, auth, opts);
    return true;
  }

  if (url.pathname === '/api/auth/desktop-pairing/start' && req.method === 'POST') {
    await desktopPairingStart(req, res, db, auth, opts);
    return true;
  }

  if (url.pathname === '/api/auth/desktop-pairing/pending' && req.method === 'GET') {
    await desktopPairingPending(res, db, auth, opts);
    return true;
  }

  if (url.pathname === '/api/auth/desktop-token/verify' && req.method === 'POST') {
    await desktopTokenVerify(req, res, db, auth, opts);
    return true;
  }

  // `POST /api/auth/desktop-presence-keys/:instance/revoke` — the owner's revoke door.
  const presenceRevokeMatch = url.pathname.match(/^\/api\/auth\/desktop-presence-keys\/([^/]+)\/revoke$/);
  if (presenceRevokeMatch && req.method === 'POST') {
    await desktopPresenceRevoke(res, db, auth, decodeURIComponent(presenceRevokeMatch[1]), opts);
    return true;
  }

  // `presence-approve` joins the action set — the SAME path serves the page (loopback)
  // and the coordinator (proven peer), split inside the handler (`desktopPairingPresenceApprove`).
  const desktopPairingMatch = url.pathname.match(/^\/api\/auth\/desktop-pairing\/([^/]+)\/(approve|deny|poll|complete|presence-approve)$/);
  if (desktopPairingMatch && req.method === 'POST') {
    const pairingId = decodeURIComponent(desktopPairingMatch[1]);
    const action = desktopPairingMatch[2];
    if (action === 'poll') await desktopPairingPoll(req, res, db, auth, pairingId, opts);
    else if (action === 'complete') await desktopPairingComplete(req, res, db, auth, pairingId, opts);
    else if (action === 'presence-approve') await desktopPairingPresenceApprove(req, res, db, auth, pairingId, opts);
    else await desktopPairingDecide(res, db, auth, pairingId, action === 'approve', opts);
    return true;
  }

  return false;
}

module.exports = {
  handleDesktopPairingApi,
  // The four small HTTP helpers above are exported because lib/mobile-auth-api.js IMPORTS them from
  // here (its own handlers use them too, and the file-size ratchet left no room for a second copy).
  // `readJsonBody`/`requestIsHttps` are additionally re-exported from that file for their other
  // importers (lib/mobile-push-api.js, server/init/03.js). `desktopCookie`/`requestIsHttps` are
  // RE-EXPORTED from lib/desktop-browser-claim.js (their definition moved there; see that file's
  // header), kept here so tests/desktop-pairing.test.js and lib/mobile-auth-api.js import unchanged.
  readJsonBody,
  sendJson,
  errorJson,
  requestIsHttps,
  desktopCookie,
  isOwnerProvenCaller,
  isProvenPeerOrLoopback,
  // Exported so the new doors and the push fallback are testable in isolation.
  desktopPairingPresenceApprove,
  desktopPresenceRevoke,
  maybePushDesktopPairing,
  // The approver summary the pair page reads off the start response, plus its count half.
  desktopPairingApprover,
  countLivePhoneApproversForRequestPath,
};

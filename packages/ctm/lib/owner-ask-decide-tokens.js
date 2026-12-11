'use strict';

// The BOX side's decide-token
// store — the single-use capability that lets a hook-park approval be decided over THIS machine's own
// pool uplink, bound to the very authenticated uplink connection the box dialled.
//
// WHY IT EXISTS. `lib/program/owner-auth.js` refuses a `pool-uplink` principal on purpose (the
// reach leg carries no hub identity, so "a peer relayed terminal input" is not owner authority).
// This module keeps that refusal and adds a narrow, route-local admission on TOP: a decision is admitted only
// when it arrives on the SAME authenticated uplink connection that was shown the ask, carrying a token
// only that connection was given, for THIS ask, once.
//
// WHAT IT STORES (per ask, per uplink connection):
//   { tokenHash, expiresAt, token }
//   * `tokenHash` is sha256(token) — the verification side (compares hashes with timingSafeEqual).
//   * `token`     is the plaintext, retained ONLY so a re-send of an UNCHANGED frame (the outbox's own
//                 30 s keepalive, or a second socket opened later) presents the SAME token the hub
//                 already stored. The hub's `noteFrame` drops an equal-`seq` frame, so a keepalive that
//                 minted a fresh token would silently invalidate the one the hub holds — a real
//                 fail-closed-as-false-refusal bug. DEVIATION from the literal field list:
//                 the plaintext never leaves this process (never logged, never in a
//                 GET payload, never in a browser frame) — see `lib/owner-asks.js` `_frameForSocket`,
//                 which is the only reader, and `lib/owner-asks-hub.js`, which strips it.
//
// LIFECYCLE: an entry is dropped when the uplink connection closes (`dropLink`), when the ask
// leaves the box's set (`retain`), and at `expiresAt` (checked on every `consume`).
//
// DI ONLY. `now` and `randomBytes` are injected so a unit test drives every verdict without a clock or
// real entropy. Node built-ins only, plus the leaf `./reach-ingress` (the module that mints the
// connection identity this store binds to) — no store, no server, no socket.

const crypto = require('node:crypto');
const { reachIngressOf } = require('./reach-ingress');

// 32 random bytes, base64url — the same strength the tree uses for its other capabilities.
const DECIDE_TOKEN_BYTES = 32;
// A floor for an ask that carries no `expiresAt` of its own: a token whose ask has no deadline is
// still not immortal. Well above the 590 s hook-park deadline, so it never shortens a real park.
const DECIDE_TOKEN_DEFAULT_TTL_MS = 15 * 60 * 1000;

const TOKEN_HEADER = 'x-ctm-owner-decide-token';

function _text(value, max) {
  const text = value === undefined || value === null ? '' : String(value);
  return max === undefined ? text : text.slice(0, max);
}

function _obj(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
}

/** The ONE ask kind a decide token is ever minted for — a pending hook-park approval. */
function isHookParkApproval(ask) {
  return !!ask && _text(ask.kind) === 'approval' && _text(ask.ref && ask.ref.attentionKind) === 'hook_park';
}

/** The uplink-connection identity a control socket arrived on, or '' when it is not one. */
function _linkInstanceIdOf(ws) {
  return _text(ws && ws.reachLinkInstanceId).slice(0, 80);
}

/**
 * The uplink-connection identity this socket may be MINTED a token for, or
 * '' when it may not. The decisive facts are the AUTHENTICATED principal `server/init/08.js` resolved
 * onto `ws.auth` — NOT the advisory `ws.reachLinkInstanceId` / `ws.reachSource` request headers, which
 * any client can declare on a socket it opens before being refused 4001:
 *   * `ws.auth` is authenticated and NOT loopback;
 *   * its `source` is this machine's OWN pool uplink (`pool-uplink`) — a direct `machine-pool` dial, a
 *     browser/owner socket, or a plain peer never mints, however the headers read;
 *   * the request's own ingress mark names a `linkInstanceId`.
 * `ws.reachSource` is kept only as a DIAGNOSTIC: if the upgrade recorded one and it disagrees with the
 * authenticated source, the two witnesses to the same connection contradict each other — refuse.
 */
function _mintableLinkInstanceId(ws) {
  const auth = _obj(ws && ws.auth);
  if (!auth || auth.authenticated !== true) return '';
  if (auth.isLoopback === true) return '';
  if (_text(auth.source) !== 'pool-uplink') return '';
  const marked = _text(ws && ws.reachSource);
  if (marked && marked !== 'pool-uplink') return '';
  return _linkInstanceIdOf(ws);
}

/** sha256 of a token, hex — the only form ever compared or stored as the verifier. */
function hashToken(token) {
  return crypto.createHash('sha256').update(String(token === undefined || token === null ? '' : token), 'utf8').digest('hex');
}

/** A constant-time comparison of two equal-length hex digests (both are sha256 hex, so lengths match). */
function _hashesEqual(a, b) {
  const left = Buffer.from(String(a || ''), 'utf8');
  const right = Buffer.from(String(b || ''), 'utf8');
  if (left.length !== right.length || left.length === 0) return false;
  try {
    return crypto.timingSafeEqual(left, right);
  } catch {
    return false; // expected: a length mismatch is already handled above; a throw can only mean mismatch
  }
}

/**
 * @param {object} [deps]
 * @param {() => number} [deps.now] the clock (ms)
 * @param {(n: number) => Buffer} [deps.randomBytes] entropy seam (tests)
 * @param {(message: string) => void} [deps.log] the reporter (one line per refusal reason, id only)
 * @param {(event: {ok: boolean, reason: string, askId: string, linkInstanceId: string}) => void} [deps.onConsumed]
 *   Fired after EVERY `consume` verdict — admitted or refused — so the caller (`lib/api/owner-asks.js`)
 *   can republish a fresh frame to the uplink. Never carries the token itself.
 */
function createDecideTokenStore(deps = {}) {
  const now = typeof deps.now === 'function' ? deps.now : () => Date.now();
  const randomBytes = typeof deps.randomBytes === 'function' ? deps.randomBytes : (n) => crypto.randomBytes(n);
  const log = typeof deps.log === 'function' ? deps.log : () => {};
  const onConsumed = typeof deps.onConsumed === 'function' ? deps.onConsumed : null;

  // askId -> Map(linkInstanceId -> { tokenHash, expiresAt, token })
  const byAsk = new Map();

  function _now() {
    return Number(now()) || 0;
  }

  function _token() {
    return Buffer.from(randomBytes(DECIDE_TOKEN_BYTES)).toString('base64url');
  }

  function _askMap(askId, create) {
    let map = byAsk.get(askId);
    if (!map && create) {
      map = new Map();
      byAsk.set(askId, map);
    }
    return map || null;
  }

  /**
   * Mint (or re-use) the token this uplink connection is handed for `askId`. A live, unexpired entry
   * for the same (askId, linkInstanceId) is REUSED so the same frame re-sent on the outbox's keepalive
   * presents one token (see the header). A consumed, dropped or expired entry is replaced.
   *
   * @returns {string} the plaintext token to place on that socket's copy of the frame
   */
  function mint({ askId, linkInstanceId, expiresAt = null } = {}) {
    const id = String(askId || '');
    const link = String(linkInstanceId || '');
    if (!id || !link) return '';
    const at = _now();
    const exp = Number.isFinite(Number(expiresAt)) && Number(expiresAt) > 0
      ? Number(expiresAt)
      : at + DECIDE_TOKEN_DEFAULT_TTL_MS;
    const map = _askMap(id, true);
    const existing = map.get(link);
    if (existing && existing.expiresAt > at) return existing.token;
    const token = _token();
    map.set(link, { tokenHash: hashToken(token), expiresAt: exp, token });
    return token;
  }

  /**
   * Verify and CONSUME a presented token. The entry is removed on first presentation whatever
   * the outcome, so a second presentation of the same token can never be admitted. The verdict is
   * reported through `onConsumed` on EVERY path, so a refusal still lets the box republish a live
   * token instead of leaving the hub holding a dead one.
   *
   * @returns {{ok: true} | {ok: false, reason: string}}
   */
  function consume({ askId, linkInstanceId, token } = {}) {
    const id = String(askId || '');
    const link = String(linkInstanceId || '');
    const presented = String(token === undefined || token === null ? '' : token);
    const verdict = _consumeVerdict(id, link, presented);
    if (onConsumed) {
      try {
        onConsumed({ ok: verdict.ok === true, reason: verdict.reason || '', askId: id, linkInstanceId: link });
      } catch (error) {
        // REPORT: the verdict is already final; a republish-hook fault must never change it
        log(`[owner-asks] decide-token consume hook failed for ${id}: ${(error && error.message) || error}`);
      }
    }
    return verdict;
  }

  function _consumeVerdict(id, link, presented) {
    if (!id || !link) return { ok: false, reason: 'no_link_binding' };
    const map = byAsk.get(id);
    const entry = map ? map.get(link) : null;
    if (!entry) return { ok: false, reason: presented ? 'no_token_for_ask' : 'token_missing' };
    // Single-use: whatever the verdict below, this entry is gone.
    map.delete(link);
    if (map.size === 0) byAsk.delete(id);
    if (!presented) return { ok: false, reason: 'token_missing' };
    if (entry.expiresAt <= _now()) return { ok: false, reason: 'token_expired' };
    if (!_hashesEqual(hashToken(presented), entry.tokenHash)) return { ok: false, reason: 'token_mismatch' };
    return { ok: true };
  }

  /** The uplink connection went away — every token it held dies with it (a reconnect re-mints). */
  function dropLink(linkInstanceId) {
    const link = String(linkInstanceId || '');
    if (!link) return 0;
    let dropped = 0;
    for (const [id, map] of [...byAsk.entries()]) {
      if (map.delete(link)) dropped += 1;
      if (map.size === 0) byAsk.delete(id);
    }
    return dropped;
  }

  /** An ask left the box's set (settled, expired, session gone) — its tokens go too. */
  function retain(askIds) {
    const keep = new Set((Array.isArray(askIds) ? askIds : []).map((id) => String(id || '')));
    let dropped = 0;
    for (const id of [...byAsk.keys()]) {
      if (!keep.has(id)) {
        dropped += byAsk.get(id).size;
        byAsk.delete(id);
      }
    }
    return dropped;
  }

  /** One line per refusal reason, the id alone (never the token, never command text). */
  function logRefusal(reason, askId) {
    log(`[owner-asks] uplink decide refused ${String(askId || '')}: ${String(reason || 'unknown')}`);
  }

  /**
   * This socket's COPY of `frame`. Only a CONTROL socket that arrived on this
   * machine's OWN pool uplink (`reachLinkInstanceId` + source `pool-uplink`) is the coordinator this
   * box dialled itself, so only it is handed a token — one per hook-park approval ask, freshly minted
   * or reused (see the header). Every other socket gets the frame UNCHANGED (the same object), so a
   * browser, a phone or a direct-dial hub never sees the field; the base `frame` is never mutated, so
   * `snapshot()` and `onChange` stay token-free.
   *
   * @returns {object} the frame to serialize for that socket
   */
  function frameForSocket(frame, ws) {
    const linkInstanceId = _mintableLinkInstanceId(ws);
    if (!linkInstanceId) return frame;
    const asks = Array.isArray(frame && frame.asks) ? frame.asks : [];
    if (!asks.some(isHookParkApproval)) return frame;
    const out = asks.map((ask) => {
      if (!isHookParkApproval(ask)) return ask;
      try {
        const token = mint({ askId: _text(ask.id), linkInstanceId, expiresAt: ask.expiresAt });
        return token ? { ...ask, decideToken: token } : ask;
      } catch (error) {
        // REPORT: a mint fault drops the token from THIS copy only — the ask is still shown and the
        // decision still reaches the owning machine over the hub's own gate.
        log(`[owner-asks] decide-token mint failed for ${_text(ask.id)}: ${(error && error.message) || error}`);
        return ask;
      }
    });
    return { ...frame, asks: out };
  }

  /**
   * The route-local admission, consulted ONLY for a request that authenticated as
   * this machine's own pool uplink (the door `lib/owner-asks-decide.js decideUplink` is; every other
   * principal goes through `lib/program/owner-auth.js`, which refuses this one on purpose).
   *
   * It admits iff ALL of: `req.ctmAuth` authenticated, `source === 'pool-uplink'`, not loopback;
   * the request's own ingress mark carries a `linkInstanceId`; the body is this machine's own ask; the
   * decision is allow|deny; the local item is a pending hook-park approval; and the presented header
   * matches (constant-time, single-use) a stored token for THIS ask on THIS connection, unexpired.
   *
   * @param {object} input
   * @param {object} input.req the inbound request (its `ctmAuth` + `socket` mark are the evidence)
   * @param {object} input.body the parsed decide body
   * @param {() => string} input.selfInstanceId this machine's id
   * @param {(id: string) => object|null} input.findAsk the caller's own local-ask reader
   * @returns {{ok: true} | {ok: false, reason: string}}
   */
  function admit({ req, body, selfInstanceId, findAsk } = {}) {
    const auth = _obj(req && req.ctmAuth);
    if (!auth || auth.authenticated !== true) return { ok: false, reason: 'unauthenticated' };
    if (auth.isLoopback === true) return { ok: false, reason: 'loopback' };
    if (_text(auth.source, 40) !== 'pool-uplink') return { ok: false, reason: 'not_pool_uplink' };
    const ingress = reachIngressOf(req);
    const linkInstanceId = _text(ingress && ingress.linkInstanceId, 80);
    if (!linkInstanceId) return { ok: false, reason: 'no_link_instance' };
    const b = _obj(body);
    if (!b) return { ok: false, reason: 'object_body_required' };
    if (_text(b.machine, 160) !== _text(typeof selfInstanceId === 'function' ? selfInstanceId() : '')) {
      return { ok: false, reason: 'not_self' };
    }
    const decision = _text(b.decision, 16).toLowerCase();
    if (decision !== 'allow' && decision !== 'deny') return { ok: false, reason: 'decision_not_allowed' };
    const id = _text(b.id, 200);
    if (!id) return { ok: false, reason: 'id_required' };
    const item = typeof findAsk === 'function' ? findAsk(id) : null;
    if (!item) return { ok: false, reason: 'no_local_ask' };
    if (!isHookParkApproval(item)) return { ok: false, reason: 'not_hook_park' };
    return consume({ askId: id, linkInstanceId, token: _text(req && req.headers && req.headers[TOKEN_HEADER], 400) });
  }

  return Object.freeze({
    mint,
    consume,
    dropLink,
    retain,
    logRefusal,
    frameForSocket,
    admit,
    // test/diagnostic seam — the number of live (askId, linkInstanceId) entries
    _size: () => {
      let n = 0;
      for (const map of byAsk.values()) n += map.size;
      return n;
    },
  });
}

/**
 * The BOX-side DOOR — the whole admission plus the refusal shape, in one place. `run` is the
 * decider's own admitted tail (`lib/owner-asks-decide.js _decideAdmitted`), so this module decides
 * WHETHER a decision arrived on this machine's own authenticated uplink connection and nothing about
 * what to decide: admit → `run`, refuse → the same 403 `owner_required` the owner gate produces.
 *
 * ONE refusal is not an authority failure. An ask that has LEFT this machine's set was settled
 * or expired, and the route's own contract for that is `409 already_decided` with nothing decided
 * ("unknown id → 409 // gone = decided/expired";
 * `_decideAdmitted`'s local branch). It is answered here, in the door, ONLY after every identity check
 * above it passed — `admit()` tests the principal, the ingress mark, `self`, the id and the decision
 * BEFORE it looks for the item — so an unauthenticated, loopback, non-uplink, foreign-machine or
 * malformed caller still gets the uniform 403 and learns nothing. Nothing is decided on either path.
 *
 * @param {object} deps
 * @param {ReturnType<createDecideTokenStore>} deps.store
 * @param {() => string} deps.selfInstanceId
 * @param {(id: string) => object|null} deps.findAsk
 * @param {(input: {req: object, body: object}) => Promise<{status: number, payload: object}>} deps.run
 * @param {(message: string) => void} deps.log one line per refusal reason, the ask id alone
 */
function createUplinkDecideDoor({ store, selfInstanceId, findAsk, run, log = () => {} } = {}) {
  return async function decideUplink({ req, body } = {}) {
    const admission = store.admit({ req, body, selfInstanceId, findAsk });
    if (admission.ok !== true) {
      log(`[owner-asks] uplink decide refused ${_text(_obj(body) && _obj(body).id, 200)}: ${_text(admission.reason)}`);
      if (_text(admission.reason, 40) === 'no_local_ask') {
        return { status: 409, payload: { ok: false, error: 'already_decided', decidedBy: null } };
      }
      return { status: 403, payload: { ok: false, error: 'owner_required' } };
    }
    return run({ req, body });
  };
}

module.exports = {
  DECIDE_TOKEN_BYTES,
  DECIDE_TOKEN_DEFAULT_TTL_MS,
  TOKEN_HEADER,
  createDecideTokenStore,
  createUplinkDecideDoor,
  hashToken,
  isHookParkApproval,
};

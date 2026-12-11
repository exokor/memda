'use strict';

// The `machine_join`
// owner-ask PRODUCER and the `machine_join` DECIDE branch, in ONE leaf module — the card for a box that
// asked to join the pool by relay, the same inbox card the permission / access asks raise.
//
// Why a leaf: lib/owner-asks.js, lib/owner-asks-decide.js and lib/api/owner-asks.js all sit at the
// 1500-line cap with no freeze/baseline entry, so each gains only a require/re-export and a one-line hook
// — the same reason lib/owner-asks-permission.js exists. This module requires nothing from those three.
//
// The producer reads the reverse-join store (lib/machine-pairing-requests-store.js, itself a leaf over
// node built-ins): one item per PENDING request this box (the coordinator) is holding, i.e. exactly the
// rows `listPendingMachinePairingRequests` returns and `cardForRequest` decorates. The decide branch
// forwards `allow`/`deny` to the SAME two functions the HTTP handlers call — injected by
// `lib/api/machine-pairing-requests.js`'s `machineJoinDeciderDeps()` — so approval registers the member
// roster row through one code path, never a second.

const store = require('./machine-pairing-requests-store');

function _text(value, max = 200) {
  return value === undefined || value === null ? '' : String(value).trim().slice(0, max);
}

/**
 * The store handle: a raw sqlite handle keeps `prepare`; the CTM db MODULE exposes only the flip-aware
 * `dbFor(table)` resolver. Mirrors lib/api/machine-pairing-requests.js `_db()` so the same `S.dbModule`
 * can be handed in directly. Anything else is "no store" and produces no asks rather than throwing.
 */
function _handle(db) {
  if (!db) return null;
  if (typeof db.prepare === 'function') return db;
  if (typeof db.dbFor === 'function') {
    try {
      return db.dbFor('machine_pairing_requests');
    } catch {
      // HANDLE: an unresolved table is "no store" — the producer answers an empty set, never a throw.
      return null;
    }
  }
  return null;
}

/** A store failure code -> the HTTP status the owner-asks route answers with (mirrors the api module). */
function _statusFor(code) {
  if (code === 'machine_pairing_request_not_found') return 404;
  if (code === 'machine_pairing_request_rate_limited') return 429;
  if (code === 'machine_pairing_request_expired' || code === 'machine_pairing_request_denied'
    || code === 'machine_pairing_request_consumed' || code === 'machine_pairing_request_approved') return 409;
  if (code === 'machine_pairing_store_unavailable' || code === 'machine_pairing_request_failed') return 500;
  return 400;
}

/** A no-longer-pending request is the stale-card case: the same `already_decided` refusal the generic
 *  gone-item path reports (lib/owner-asks-decide.js), so every surface reads one sentence. */
function _stale(code) {
  return code === 'machine_pairing_request_expired' || code === 'machine_pairing_request_denied'
    || code === 'machine_pairing_request_consumed' || code === 'machine_pairing_request_approved';
}

/**
 * The `machine_join` producer — one item per pending reverse-join request on this box, legacy array
 * shape (the `sources` adapter contract lib/owner-asks.js reads). `db` is the CTM db module (or a raw
 * handle); `machine`/`machineName` are THIS box, the ask's owner. The item carries everything the card
 * prints — the requester's name, its key fingerprint and the 6-digit compare code.
 *
 * @param {{ db?: object, machine: string, machineName: string, now?: () => number }} deps
 * @returns {Array<object>} the ask items (empty when the store is not reachable)
 */
function machineJoinAsks({ db, machine, machineName, now = Date.now }) {
  const handle = _handle(db);
  if (!handle) return [];
  const atMs = Number(now());
  let rows = [];
  try {
    rows = store.listPendingMachinePairingRequests(handle, { atMs });
  } catch {
    // REPORT: a store read fault answers an empty set (the card leaves the inbox) rather than throwing
    // into the frame build; the next collect retries.
    return [];
  }
  const items = [];
  for (const request of Array.isArray(rows) ? rows : []) {
    if (!request || !_text(request.id, 200)) continue;
    // `listPendingMachinePairingRequests` keeps an APPROVED-but-uncollected row (its SQL drops only
    // denied/consumed/expired). The card is for a request that still needs a DECISION, so an approved
    // one leaves the set now — the member collects the grant on its own poll.
    if (store.machinePairingRequestState(request, atMs) !== 'pending') continue;
    const card = store.cardForRequest(request);
    const name = _text(card.name, 200) || 'A machine';
    const keyFingerprint = _text(card.keyFingerprint, 64);
    const compare = _text(card.compare, 6);
    items.push({
      id: `machine_join:${_text(request.id, 200)}`,
      kind: 'machine_join',
      machine,
      machineName,
      sessionId: '',
      sessionLabel: '',
      title: `${name} asks to join the pool`,
      detail: `${name} wants to join this pool. Its key fingerprint is ${keyFingerprint || 'unknown'}; `
        + `match this code with the one shown on ${name}: ${compare || '------'}.`,
      createdAt: Number(request.createdAt) || 0,
      expiresAt: Number(request.expiresAt) || null,
      dismissible: true,
      actions: ['allow', 'deny'],
      ref: { requestId: _text(request.id, 200), name, keyFingerprint, compare },
    });
  }
  return items;
}

/**
 * The `machine_join` decide branch. `allow` approves, `deny` denies — through the SAME cores the
 * HTTP handlers call (`approve`/`deny` in lib/api/machine-pairing-requests.js, which own the store write
 * and the roster registration). The two are injected so this module stays leaf; a missing pair answers
 * 503. `markDirty` republishes the box's own ask set so the settled card leaves every hub promptly.
 *
 * @param {{ approve?: (requestId: string) => Promise<object>, deny?: (requestId: string) => Promise<object>,
 *           markDirty?: () => void, publicRequest?: (request: object) => object }} deps
 * @returns {(args: {item: object, decision: string}) => Promise<{status: number, payload: object}>}
 */
function createMachineJoinDecider({ approve = null, deny = null, markDirty = null, publicRequest = null } = {}) {
  return async function decideMachineJoin({ item, decision }) {
    if (decision !== 'allow' && decision !== 'deny') {
      // Only the two card verbs; `dismiss` is handled before this branch, and open/check/choose/reply
      // are not decisions this kind has.
      return { status: 400, payload: { ok: false, error: 'not_decidable' } };
    }
    const fn = decision === 'allow' ? approve : deny;
    if (typeof fn !== 'function') {
      return { status: 503, payload: { ok: false, error: 'owner_asks_unavailable' } };
    }
    const ref = item && item.ref && typeof item.ref === 'object' ? item.ref : {};
    const requestId = _text(ref.requestId, 200);
    if (!requestId) {
      // A card with no request id is stale/unusable — the same refusal the generic gone-item path gives.
      return { status: 409, payload: { ok: false, error: 'already_decided', decidedBy: null } };
    }
    let request = null;
    try {
      request = await fn(requestId);
    } catch (error) {
      const code = _text(error && error.message, 200) || 'machine_pairing_request_failed';
      if (_stale(code)) return { status: 409, payload: { ok: false, error: 'already_decided', decidedBy: null } };
      return { status: _statusFor(code), payload: { ok: false, error: code } };
    }
    if (typeof markDirty === 'function') markDirty();
    const publicRow = typeof publicRequest === 'function' ? publicRequest(request) : undefined;
    return {
      status: 200,
      payload: {
        ok: true,
        state: decision === 'allow' ? 'approved' : 'denied',
        ...(publicRow === undefined ? {} : { request: publicRow }),
      },
    };
  };
}

module.exports = { machineJoinAsks, createMachineJoinDecider };

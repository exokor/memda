'use strict';

// The HUB GRANT
// DECISION QUEUE.
//
// WHY IT EXISTS. The owner reads a grant card on the hub and clicks Approve while the
// machine that OWNS the card is restarting. The forwarded decide answers a transport 503
// (`machine_restarting` / `machine_unreachable` / `machine_link_down`) and the click used to vanish.
// This queue holds it on the hub (a SECOND decision-outbox instance, its own file) and delivers it once
// the machine is back.
//
// DELIVERY. Over the SAME peer-signed forward `lib/remote-session-forward.js` uses, with the
// owner-assert the CLICK captured, one per leg:
//   GET  /api/programs/grants/<gid>/card?session=<EM>        (assert `card:<gid>`)     -> nonce
//   POST /api/programs/grants/<gid>/<verb>?session=<EM>      (assert `<verb>:<gid>`)   -> the decision
// The box admits both through its UNCHANGED hub-forward branch (lib/program/owner-auth.js:265-271): a
// proven `machine-pool` caller plus the header whose value re-derives from the path. Nothing about the
// box changes.
//
// SETTLE. A transport 503 on EITHER leg requeues; every other status is an ANSWER and
// settles the entry (see `_settleDecide`/`_settleCard`).
//
// TRIGGERS. A registry health transition to `reachable`, a link-ready note, and — the polling
// fallback for a missed edge — one backoff timer per machine WITH entries (5 s, doubling, capped at
// 60 s), cleared the moment the machine has none. The timer is `unref`ed by the default `setTimer`, so
// it never holds the process open.
//
// DI ONLY, AND ZERO REQUIRES (test-reach-lint hubFilesOver25Pct). `outbox`, `resolveSessionOwner`,
// `machineHealth`, `forward`, `onHealthTransition`, `ownerAuthOf`, `ownerAssertValueFor`,
// `ownerAssertHeader`, `catalog`, `proxy`, `now`, `log` and `setTimer` are ALL injected by the
// production wiring in `server/init/03.js` (which is where the real modules are required). This file
// requires NOTHING — not even lazily — so it is a true leaf: the reach ratchet counts a literal
// `require()` at ANY depth (tools/test-impact-graph.js), and a lazy require inside a function is still
// an edge. A missing dep FAILS CLOSED (403 owner_session_required / 503 store_unavailable) — never
// open; see `_auth`, `queue()` and `_defaultForward`.

// The 503 codes that mean "the link is down", never "the owner refused" — the only states
// that stay queued. Every 401/403/404/409/500 is an ANSWER and settles the entry.
const TRANSPORT_CODES = new Set(['machine_unreachable', 'machine_restarting', 'machine_link_down']);
// The id a queued grant decision is filed under — `grant:<gid>` (`pendingFor`/`settledFor` read
// it back; the prefix is what tells a grant row from an owner-ask row if the two ever share a reader).
const GRANT_ID_PREFIX = 'grant:';
// The backoff a machine with queued entries retries on — 5 s, doubling, capped at 60 s.
const BACKOFF_BASE_MS = 5000;
const BACKOFF_MAX_MS = 60000;

function _text(value, max = 200) {
  return value === undefined || value === null ? '' : String(value).trim().slice(0, max);
}

function _obj(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
}

/** The `gid` a queued id names, or '' for a row this queue did not file. */
function _gidOf(id) {
  const value = _text(id, 200);
  return value.startsWith(GRANT_ID_PREFIX) ? value.slice(GRANT_ID_PREFIX.length) : '';
}

/** The box's card path for `gid` (percent-encoded once, so the assert and the path agree). */
function _cardPath(gid) {
  return `/api/programs/grants/${encodeURIComponent(gid)}/card`;
}

/** The box's decide path for `gid` + `verb` (same encoding as the card path). */
function _decidePath(gid, verb) {
  return `/api/programs/grants/${encodeURIComponent(gid)}/${encodeURIComponent(verb)}`;
}

/** The `?session=<EM>` suffix a delivery URL carries, or '' when the entry has none. */
function _sessionQuery(session) {
  return session ? `?session=${encodeURIComponent(session)}` : '';
}

/** The status code of a forward answer, as a number (0 when it is not one). */
function _statusOf(res) {
  const status = Number(res && res.status);
  return Number.isFinite(status) ? status : 0;
}

/** The `code`/`error` an answer names, bounded. */
function _codeOf(payload) {
  const row = _obj(payload) || {};
  return _text(row.code || row.error, 80);
}

/**
 * The `expiresAtCap` from the card values the owner read — `min(card.expires_at,
 * card.pending_until)`, or `undefined` when neither parses. The sentinel matters: the `enqueue`
 * reads the cap with `Number(expiresAtCap)`, so a `null` would arrive as `0` and expire the entry on
 * the spot; `undefined` is what leaves the 24 h TTL standing.
 */
function _capOf(expiresAt, pendingUntil) {
  const caps = [Date.parse(String(expiresAt || '')), Date.parse(String(pendingUntil || ''))].filter((ms) => Number.isFinite(ms));
  return caps.length ? Math.min(...caps) : undefined;
}

/**
 * The production `forward` — resolve the machine's registry row (which also refuses
 * `unreachable`/`restarting` as 503 codes) and dial it with the peer-signed forward, attaching the ONE
 * header a hub may write. A thrown dial is the same honest 503.
 *
 * `catalog` (`lib/remote-machine-catalog.js`) and `ownerAssertHeader` (`lib/program/owner-auth.js`'s
 * `OWNER_ASSERT_HEADER`) are INJECTED by the boot — this file requires neither, lazily or otherwise.
 * An unwired dial refuses with the SAME 503 an unreachable machine produces, so a missing dep can never
 * send an unasserted forward to a box (fail closed, never open).
 */
function _defaultForward(deps, log) {
  return async function forward(args) {
    const mirror = { machineInstanceId: _text(args.machine, 160), machineName: _text(args.machineName, 200) };
    if (typeof deps.catalog !== 'function' || !deps.ownerAssertHeader) {
      log(`[grant-queue] forward to ${mirror.machineInstanceId} refused: the dial is not wired (no catalog / owner-assert header)`);
      return { status: 503, payload: { ok: false, error: 'machine_unreachable', machine: mirror.machineInstanceId } };
    }
    const catalog = deps.catalog();
    let target = null;
    try {
      target = catalog && typeof catalog.resolveForwardTarget === 'function' ? catalog.resolveForwardTarget(mirror, deps.deps || {}) : null;
    } catch (error) {
      log(`[grant-queue] catalog lookup failed for ${mirror.machineInstanceId}: ${(error && error.message) || error}`);
      target = null;
    }
    if (!target || target.ok !== true) {
      const body = _obj(target && target.body) || {};
      return { status: 503, payload: { ok: false, error: _text(body.code, 80) || 'machine_unreachable', machine: mirror.machineInstanceId } };
    }
    // The catalog's own resolved proxy is the production dial (its `forwardMachineHttp` carries the
    // per-target peer credential + RFC 9421 signature); a caller/test may override the whole dial. An
    // unwired dial is the same honest 503, never a throw.
    const proxy = typeof deps.proxy === 'function'
      ? deps.proxy()
      : (target.proxy && typeof target.proxy.forwardMachineHttp === 'function' ? target.proxy.forwardMachineHttp : null);
    if (typeof proxy !== 'function') {
      log(`[grant-queue] forward to ${mirror.machineInstanceId} refused: no dial (inject proxy, or a catalog target carrying one)`);
      return { status: 503, payload: { ok: false, error: 'machine_unreachable', machine: mirror.machineInstanceId } };
    }
    const extraHeaders = args.assert ? { [deps.ownerAssertHeader]: _text(args.assert, 120) } : null;
    let result = null;
    try {
      result = await proxy({
        machine: target.machine,
        pathname: args.pathname,
        search: args.search || '',
        method: args.method || 'GET',
        body: args.body === null || args.body === undefined ? '' : (typeof args.body === 'string' ? args.body : JSON.stringify(args.body)),
        extraHeaders,
        deps: deps.deps || {},
      });
    } catch (error) {
      log(`[grant-queue] forward to ${mirror.machineInstanceId} failed: ${(error && error.message) || error}`);
      return { status: 503, payload: { ok: false, error: 'machine_unreachable', machine: mirror.machineInstanceId } };
    }
    if (!result || result.ok !== true) {
      return { status: 503, payload: { ok: false, error: _text(result && result.code, 80) || 'machine_unreachable', machine: mirror.machineInstanceId } };
    }
    let payload = null;
    try {
      payload = _obj(JSON.parse(String(result.text == null ? '' : result.text)));
    } catch {
      payload = null; // REPORT: a non-JSON answer is a failed forward, not an owner refusal
    }
    if (!payload) return { status: 503, payload: { ok: false, error: 'machine_unreachable', machine: mirror.machineInstanceId } };
    return { status: Number(result.status) || 502, payload };
  };
}

/**
 * The hub grant decision queue.
 *
 * @param {object} deps
 * @param {object} deps.outbox the SECOND decision-outbox instance (file `grant-decision-outbox.json`,
 *   `bootScoped: () => false`, `requireInSet: false`) this queue enqueues into and drains.
 * @param {(req: object, url: URL|null, session: string) => ({machineInstanceId, machineName}|null)} [deps.resolveSessionOwner]
 * @param {(machine: string) => (string|{status: string, linkDown: boolean})} [deps.machineHealth]
 * @param {(args: object) => Promise<{status: number, payload: object}>} [deps.forward] the peer-signed dial.
 * @param {(listener: Function) => Function} [deps.onHealthTransition] the registry subscription.
 * @returns {{queue: Function, cancel: Function, view: Function, deliver: Function, noteLinkReady: Function, stop: Function}}
 */
function createGrantDecisionQueue(deps = {}) {
  const outbox = deps.outbox;
  if (!outbox || typeof outbox.enqueue !== 'function' || typeof outbox.takeDeliverable !== 'function') {
    throw new TypeError('createGrantDecisionQueue: an outbox with enqueue/takeDeliverable/settle/requeue is required');
  }
  const now = typeof deps.now === 'function' ? deps.now : () => Date.now();
  const log = typeof deps.log === 'function' ? deps.log : () => {};
  const setTimer = typeof deps.setTimer === 'function'
    ? deps.setTimer
    : (fn, ms) => { const handle = setTimeout(fn, ms); if (handle && typeof handle.unref === 'function') handle.unref(); return handle; };
  const clearTimer = typeof deps.clearTimer === 'function' ? deps.clearTimer : (handle) => clearTimeout(handle);
  // The owner gate and the binding-assert binder are INJECTED (lib/program/owner-auth.js's
  // `ownerAuthOf` / `ownerAssertValueFor`, wired in server/init/03.js). A missing gate refuses with 403
  // (see `_auth`) and a missing binder refuses with 503 store_unavailable (see `queue`) — never open.
  const ownerAuthOf = typeof deps.ownerAuthOf === 'function' ? deps.ownerAuthOf : null;
  const ownerAssertValueFor = typeof deps.ownerAssertValueFor === 'function' ? deps.ownerAssertValueFor : null;
  const machineHealth = typeof deps.machineHealth === 'function' ? deps.machineHealth : () => 'unknown';
  const resolveSessionOwner = typeof deps.resolveSessionOwner === 'function' ? deps.resolveSessionOwner : () => null;
  const forward = typeof deps.forward === 'function' ? deps.forward : _defaultForward(deps, log);

  const inflight = new Map(); // machine -> Promise (one delivery per machine at a time)
  const backoff = new Map(); // machine -> {delay, handle} (a timer only while that machine has entries)
  let stopped = false;
  let unsubscribeHealth = null;

  function _at() {
    const at = Number(now());
    return Number.isFinite(at) ? Math.floor(at) : 0;
  }

  /** The machine's state — a plain status string, or `{status, linkDown}`. */
  function _state(machine) {
    let raw = null;
    try {
      raw = machineHealth(machine);
    } catch (error) {
      log(`[grant-queue] health read failed for ${machine}: ${(error && error.message) || error}`);
      raw = null;
    }
    if (typeof raw === 'string') return { status: _text(raw, 40), linkDown: false };
    return { status: _text(raw && raw.status, 40), linkDown: !!(raw && raw.linkDown) };
  }

  /**
   * Is `machine` in a TRANSPORT state — the only state the queue may hold a decision in?
   * `true` for registry health 'restarting'/'unreachable' or a known-dead relay link; `false` for
   * 'reachable' AND for an unknown row (an unprovable down is not queued — the client simply retries
   * the live path, which keeps the live path byte-identical).
   */
  function _isDown(machine) {
    const state = _state(machine);
    if (state.linkDown) return true;
    return state.status === 'restarting' || state.status === 'unreachable';
  }

  function _ownerOf(req, session) {
    let url = null;
    try {
      url = req && req.url ? new URL(String(req.url), 'http://localhost') : null;
    } catch {
      url = null; // expected: an unparseable url carries no owner hint; the catalog still resolves
    }
    try {
      return resolveSessionOwner(req, url, session) || null;
    } catch (error) {
      log(`[grant-queue] owner resolution failed for ${session}: ${(error && error.message) || error}`);
      return null;
    }
  }

  function _auth(req) {
    try {
      const auth = typeof ownerAuthOf === 'function' ? ownerAuthOf(req) : null;
      return auth && auth.ok === true ? auth : { ok: false };
    } catch {
      /* expected: an unreadable owner context refuses the route rather than queueing for a stranger */
      return { ok: false };
    }
  }

  // ---- The backoff timer (5 s, doubling, cap 60 s), only while the machine has entries -------

  function _clearBackoff(machine) {
    const entry = backoff.get(machine);
    if (!entry) return;
    backoff.delete(machine);
    try {
      clearTimer(entry.handle);
    } catch {
      /* expected: an already-fired timer is harmless */
    }
  }

  function _schedule(machine) {
    if (stopped) return;
    const prev = backoff.get(machine);
    const delay = prev ? Math.min(prev.delay * 2, BACKOFF_MAX_MS) : BACKOFF_BASE_MS;
    _clearBackoff(machine);
    const handle = setTimer(() => {
      if (stopped) return;
      Promise.resolve(deliver(machine)).catch((error) => {
        log(`[grant-queue] backoff delivery failed for ${machine}: ${(error && error.message) || error}`);
      });
    }, delay);
    backoff.set(machine, { delay, handle });
  }

  // ---- The delivery ------------------------------------------------------------------------

  /** The settle mapping for the card leg. `null` = the leg succeeded (a nonce is on the way). */
  function _settleCard(res) {
    const status = _statusOf(res);
    if (status >= 200 && status < 300) return null;
    const code = _codeOf(res.payload);
    if (status === 503 && TRANSPORT_CODES.has(code)) return { kind: 'requeue', code };
    if (status === 404 && code === 'grant_not_found') return { kind: 'moot', detail: 'grant_gone' };
    return { kind: 'refused', code: `${status}:${code || 'unknown'}` };
  }

  /** The settle mapping for the decide leg. */
  function _settleDecide(res) {
    const status = _statusOf(res);
    const payload = _obj(res.payload) || {};
    const code = _codeOf(payload);
    if (status >= 200 && status < 300) {
      const already = _text(payload.already, 40);
      return { kind: 'delivered', detail: already ? `already_${already}` : null };
    }
    if (status === 503 && TRANSPORT_CODES.has(code)) return { kind: 'requeue', code };
    if (status === 404 && code === 'grant_not_found') return { kind: 'moot', detail: 'grant_gone' };
    if (status === 409) {
      if (code === 'card_changed') return { kind: 'refused', code: 'card_changed' };
      if (payload.settled === true) {
        if (code === 'pending_expired' || code === 'expired') return { kind: 'expired_undelivered', detail: 'card_expired' };
        return { kind: 'settled_elsewhere', code };
      }
    }
    return { kind: 'refused', code: `${status}:${code || 'unknown'}` };
  }

  /** Apply one mapped outcome to the outbox; returns the outcome kind. */
  function _apply(entry, outcome) {
    if (!outcome) return 'delivered';
    switch (outcome.kind) {
      case 'requeue': outbox.requeue(entry, outcome.code); return 'requeued';
      case 'moot': outbox.settle(entry, 'moot', outcome.detail); return 'moot';
      case 'expired_undelivered': outbox.settle(entry, 'expired_undelivered', outcome.detail); return 'expired';
      case 'settled_elsewhere': outbox.settle(entry, 'settled_elsewhere', outcome.code); return 'settled';
      case 'refused': outbox.settle(entry, 'refused', outcome.code); return 'refused';
      default: outbox.settle(entry, 'delivered', outcome.detail); return 'delivered';
    }
  }

  async function _dial(args) {
    try {
      const res = await forward(args);
      return _obj(res) || { status: 503, payload: { ok: false, error: 'machine_unreachable' } };
    } catch (error) {
      // REPORT: a throwing transport is the machine being gone, never a lost decision
      log(`[grant-queue] forward to ${args.machine} failed: ${(error && error.message) || error}`);
      return { status: 503, payload: { ok: false, error: 'machine_unreachable' } };
    }
  }

  /** Deliver ONE taken entry — card leg then decide leg — and settle or requeue it. */
  async function _deliverEntry(machine, entry) {
    const gid = _gidOf(entry.id);
    const body = _obj(entry.body) || {};
    const verb = _text(body.decision, 16);
    const asserts = _obj(entry.ownerAssert) || { card: '', decide: '' };
    const search = _sessionQuery(_text(body.session, 200));
    const card = await _dial({ machine, machineName: _text(entry.machineName, 200), pathname: _cardPath(gid), search, method: 'GET', body: null, assert: _text(asserts.card, 120) });
    const cardOutcome = _settleCard(card);
    if (cardOutcome) return _apply(entry, cardOutcome);
    const nonce = _text(_obj(card.payload) && card.payload.nonce, 200);
    if (!nonce) return _apply(entry, { kind: 'refused', code: `${_statusOf(card)}:no_nonce` });
    const decide = await _dial({
      machine, machineName: _text(entry.machineName, 200), pathname: _decidePath(gid, verb), search, method: 'POST',
      body: { nonce, expect_fingerprint: _text(body.fingerprint, 200) }, assert: _text(asserts.decide, 120),
    });
    return _apply(entry, _settleDecide(decide));
  }

  async function _deliverMachine(machine) {
    const taken = outbox.takeDeliverable(machine, { bootId: '', askIds: new Set() });
    let delivered = 0;
    for (const entry of taken) {
      try {
        if (await _deliverEntry(machine, entry) === 'delivered') delivered += 1;
      } catch (error) {
        // REPORT: a settle/settle-mapping fault must not lose the entry — put it back for the next try
        log(`[grant-queue] delivery of ${entry.id} failed: ${(error && error.message) || error}`);
        outbox.requeue(entry, 'delivery_failed');
      }
    }
    if (outbox.pendingFor(machine).length === 0) _clearBackoff(machine); else _schedule(machine);
    return { machine, delivered };
  }

  /**
   * Deliver every queued decision for `machine`, one at a time. A per-machine in-flight
   * lock coalesces concurrent triggers into ONE delivery run (the meta-test: ten concurrent calls,
   * one forward pair), and an entry is REMOVED before its legs run (the outbox's exactly-once hand-over).
   */
  function deliver(machine) {
    const id = _text(machine, 160);
    if (!id) return Promise.resolve({ machine: '', delivered: 0 });
    if (inflight.has(id)) return inflight.get(id);
    const run = _deliverMachine(id).catch((error) => {
      // REPORT: never reject a trigger; the entry stays queued for the next one
      log(`[grant-queue] delivery run for ${id} failed: ${(error && error.message) || error}`);
      return { machine: id, delivered: 0, error: _text((error && error.message) || error, 200) };
    }).finally(() => { inflight.delete(id); });
    inflight.set(id, run);
    return run;
  }

  /** A link-ready note from the boot's own seam (the health transition is the primary signal). */
  function noteLinkReady(machine) {
    const id = _text(machine, 160);
    if (!id) return Promise.resolve({ machine: '', delivered: 0 });
    if (outbox.pendingFor(id).length === 0) return Promise.resolve({ machine: id, delivered: 0 });
    return deliver(id);
  }

  // ---- The hub-local routes ----------------------------------------------------------------

  /**
   * Hold an owner decision for a machine that is down. 400 on a missing verb/session/fingerprint,
   * 403 without the owner gate, 409 `machine_live` when the machine answers (or the session is local),
   * 202 otherwise.
   */
  function queue(req, input = {}) {
    const auth = _auth(req);
    if (auth.ok !== true) return { status: 403, payload: { ok: false, code: 'owner_session_required' } };
    const gid = _text(input.gid, 200);
    const verb = _text(input.verb, 16);
    const session = _text(input.session, 200);
    if (verb !== 'approve' && verb !== 'deny') return { status: 400, payload: { ok: false, code: 'invalid_verb' } };
    if (!session) return { status: 400, payload: { ok: false, code: 'session_required' } };
    const fingerprint = _text(input.fingerprint, 200);
    if (!fingerprint) return { status: 400, payload: { ok: false, code: 'fingerprint_required' } };
    if (!gid) return { status: 400, payload: { ok: false, code: 'gid_required' } };
    const owner = _ownerOf(req, session);
    if (!owner) return { status: 409, payload: { ok: false, code: 'machine_live' } };
    const machine = _text(owner.machineInstanceId, 160);
    if (!machine) return { status: 409, payload: { ok: false, code: 'machine_live' } };
    if (!_isDown(machine)) return { status: 409, payload: { ok: false, code: 'machine_live' } };
    // Without the binder there is no assert the box could re-derive, so the decision cannot be
    // held — refuse the write (503) rather than store an entry that would be refused on delivery.
    if (typeof ownerAssertValueFor !== 'function') return { status: 503, payload: { ok: false, code: 'store_unavailable' } };
    const id = GRANT_ID_PREFIX + gid;
    const queued = outbox.enqueue({
      machine,
      id,
      bootId: '',
      body: { decision: verb, session, fingerprint },
      ownerAssert: {
        card: ownerAssertValueFor('GET', _cardPath(gid)),
        decide: ownerAssertValueFor('POST', _decidePath(gid, verb)),
      },
      by: _text(auth.client, 120),
      expiresAtCap: _capOf(input.expires_at, input.pending_until),
    });
    if (!queued || queued.ok !== true) return { status: 500, payload: { ok: false, code: 'queue_failed' } };
    _schedule(machine);
    return {
      status: 202,
      payload: {
        ok: true, queued: true, machine, machineName: _text(owner.machineName, 200), id, verb, expiresAt: queued.expiresAt,
      },
    };
  }

  /** The owner's Undo — 200 when something was queued, 404 otherwise. */
  function cancel(req, input = {}) {
    const auth = _auth(req);
    if (auth.ok !== true) return { status: 403, payload: { ok: false, code: 'owner_session_required' } };
    const gid = _text(input.gid, 200);
    const session = _text(input.session, 200);
    if (!gid || !session) return { status: 404, payload: { ok: false, code: 'not_queued' } };
    const owner = _ownerOf(req, session);
    if (!owner) return { status: 404, payload: { ok: false, code: 'not_queued' } };
    const machine = _text(owner.machineInstanceId, 160);
    if (!machine || outbox.cancel(machine, GRANT_ID_PREFIX + gid) !== true) return { status: 404, payload: { ok: false, code: 'not_queued' } };
    if (outbox.pendingFor(machine).length === 0) _clearBackoff(machine);
    return { status: 200, payload: { ok: true, cancelled: true } };
  }

  /** What this EM session has queued/settled on the hub, with its machine's health. */
  function view(session, opts = {}) {
    const owner = opts.owner || _ownerOf(opts.req || null, _text(session, 200));
    if (!owner) return { machineName: '', health: 'live', queued: [], settled: [] };
    const machine = _text(owner.machineInstanceId, 160);
    const queued = outbox.pendingFor(machine).map((row) => ({
      gid: _gidOf(row.id), verb: row.decision, queuedAt: row.queuedAt, expiresAt: row.expiresAt,
      ...(row.lastAttempt ? { lastAttempt: row.lastAttempt } : {}),
    })).filter((row) => row.gid);
    const settled = outbox.settledFor(machine).map((row) => ({
      gid: _gidOf(row.id), verb: row.decision, outcome: row.outcome, detail: row.detail, at: row.at,
    })).filter((row) => row.gid);
    return { machineName: _text(owner.machineName, 200), health: _state(machine).status || 'unknown', queued, settled };
  }

  /** Tear down the health subscription and every timer (a boot shutdown, or a unit test's cleanup). */
  function stop() {
    stopped = true;
    for (const machine of [...backoff.keys()]) _clearBackoff(machine);
    if (typeof unsubscribeHealth === 'function') {
      try {
        unsubscribeHealth();
      } catch {
        /* expected: an unsubscribing fault must not fail the shutdown */
      }
    }
    unsubscribeHealth = null;
  }

  if (typeof deps.onHealthTransition === 'function') {
    try {
      unsubscribeHealth = deps.onHealthTransition((event) => {
        const machine = _text(event && event.instanceId, 160);
        if (!machine || _text(event && event.to, 40) !== 'reachable') return;
        if (outbox.pendingFor(machine).length === 0) return;
        Promise.resolve(deliver(machine)).catch((error) => {
          log(`[grant-queue] health-triggered delivery failed for ${machine}: ${(error && error.message) || error}`);
        });
      });
    } catch (error) {
      log(`[grant-queue] health subscription failed: ${(error && error.message) || error}`);
    }
  }

  return Object.freeze({ queue, cancel, view, deliver, noteLinkReady, stop, _at });
}

// The boot-published instance the two hub-LOCAL route rows read. A module holder, not
// `S._deps`, because `lib/api/programs`'s `configure()` REBUILDS its deps object and runs in a LATER
// server/init file than the one that builds this queue, so a `_deps` field written at build time would
// be dropped. `lib/**` may not require `server/**`, so the boot (server/init/03.js) publishes here.
let _activeQueue = null;

/** Publish (or clear, with `null`) the process's one grant-decision queue. */
function setActiveQueue(queue) {
  _activeQueue = queue && typeof queue.queue === 'function' ? queue : null;
  return _activeQueue;
}

/** The process's grant-decision queue, or null before boot (the routes answer 503). */
function activeQueue() {
  return _activeQueue;
}

module.exports = { createGrantDecisionQueue, TRANSPORT_CODES, GRANT_ID_PREFIX, setActiveQueue, activeQueue };


'use strict';

// The ROUTE GUARD a
// landing forward on an OUTBOUND-ONLY member must pass before it dispatches.
//
// WHY THIS EXISTS. A `land submit` on an outbound-only member
// M hands its packet to the LOCAL CTM's `POST /api/hub-bridge/call`, which relays it to the named
// integrator over whichever hub M has connected (lib/hub-bridge-box.js `_selectAndSend` :1146 ->
// `_relayCandidateHubs` :1029 -> `_relayAnyCandidate` :1070). On a pool fleet M also holds DIRECT mesh
// links to its pool peers (lib/pool-link-mesh.js), so when M's uplink to its COORDINATOR was not yet
// linked, the only connected hub was a mesh peer and the frame was relayed by THAT peer. The integrator
// admits a relayed call only from the caller itself or from the caller's pool COORDINATOR
// (lib/api/hub-bridge.js:452-466, `relay_actor_untrusted`), so it refused the forward — and because a
// 403 is a POST-dispatch answer, the carrier walk stopped there (`hub-bridge-box.js` `_relayAnyCandidate`
// `forward_transport_refused: relay_actor_untrusted`). The SAME submit with the uplink linked
// worked, because then M's own coordinator hub serves the call.
//
// The intended route is therefore the member's OWN uplink to the coordinator — the coordinator hub link
// on the local CTM, which the uplink dial (lib/pool-uplink.js) opens. This module makes the landing
// layer wait for that link (bounded) and NEVER let the call out while it is down:
//
//   * not outbound-only      -> no gate at all: today's routing, byte for byte (`inForce !== true`);
//   * outbound-only, linked  -> dispatch immediately;
//   * outbound-only, unlinked-> poll `linkState()` through the INJECTED clock up to `waitMs`, then
//                               dispatch if it linked;
//   * still unlinked         -> throw `forward_link_down` (retryable) — `forward.js` classes it
//                               TRANSIENT, so the packet is parked and replayed by the queue itself and
//                               the lane never resubmits. Nothing is ever sent to a mesh peer.
//
// The link state is read by an INJECTED `linkState()` (production: a loopback read of the local CTM —
// `forward-pool-transport.js#createSelfLinkState`), so a unit test drives every shape with a fake clock
// and no real sleep or socket. A read that FAILS is UNKNOWN, never a failed forward: it is treated as
// "no fact", exactly the rule lib/landing/forward-link-kind.js already sets for a submit-time
// lookup — an unreadable fact must not park a healthy member's work.

const { landingError } = require('./git');

// The ONE typed detail code this guard raises, and the ceiling it waits for a link at submit time.
const FORWARD_LINK_DOWN_CODE = 'forward_link_down';
const UPLINK_WAIT_MS = 30 * 1000;
const UPLINK_POLL_MS = 1000;
const BUSY_HUB_CODE = 'hub_busy';

/**
 * The retryable refusal: the transport's one `forward_transport_refused` shape (forward-pool-transport
 * `refusal`), with `detail.code = forward_link_down` and `detail.retryable = true`. `forward.js`
 * `TRANSIENT_DETAIL_CODES` names the code, so the job PARKS and the queue replays the same packet.
 */
function forwardLinkDown(message, detail = {}) {
  return landingError('forward_transport_refused', `${FORWARD_LINK_DOWN_CODE}: ${message}`, {
    detail: { code: FORWARD_LINK_DOWN_CODE, retryable: true, ...detail },
  });
}

/**
 * One reading of `linkState()`, normalized to the two facts this guard needs, or `null` for UNKNOWN.
 * A missing reader, a non-object answer and a throw are all UNKNOWN.
 *
 * @returns {Promise<{inForce: boolean, linked: boolean, reason: string|null}|null>}
 */
async function readState(linkState) {
  if (typeof linkState !== 'function') return null;
  let raw;
  try {
    raw = await linkState();
  } catch {
    return null; // expected: an unreadable link state is UNKNOWN, never a failed forward
  }
  if (!raw || typeof raw !== 'object') return null;
  return {
    inForce: raw.inForce === true,
    linked: raw.linked === true,
    reason: typeof raw.reason === 'string' && raw.reason ? raw.reason : null,
  };
}

/**
 * The route guard for ONE pool transport: `{ awaitReady(), waitMs }`.
 *
 * @param {object} [deps]
 * @param {() => (object|Promise<object>)} [deps.linkState] the box's own facts `{inForce, linked}`
 *        (production: a loopback read; a throw or a non-object is UNKNOWN).
 * @param {() => number} [deps.now] the injected clock (ms).
 * @param {(ms:number) => Promise<void>} [deps.sleep] the injected sleeper; production unref's its timer
 *        so a waiting forward never holds the process open by itself.
 * @param {number} [deps.waitMs] the bounded wait (default 30 s).
 * @param {number} [deps.pollMs] the poll interval (default 1 s).
 */
function createUplinkRoute({ linkState, now = Date.now, sleep, waitMs = UPLINK_WAIT_MS, pollMs = UPLINK_POLL_MS } = {}) {
  const clock = typeof now === 'function' ? now : Date.now;
  const wait = Number.isFinite(waitMs) && waitMs > 0 ? waitMs : UPLINK_WAIT_MS;
  const interval = Number.isFinite(pollMs) && pollMs > 0 ? pollMs : UPLINK_POLL_MS;
  const realSleep = typeof sleep === 'function'
    ? sleep
    : (ms) => new Promise((resolve) => { const timer = setTimeout(resolve, ms); if (timer && typeof timer.unref === 'function') timer.unref(); });

  /**
   * Resolve once the member's own coordinator uplink is linked (or immediately when this box is not an
   * outbound-only member, or when the link state is UNKNOWN). Throw `forward_link_down` when the link
   * stayed down for the whole bounded wait.
   */
  let inForce = false; // the last state this guard read: true only for an outbound-only member
  async function awaitReady() {
    const first = await readState(linkState);
    inForce = !!first && first.inForce === true;
    if (first === null) return;   // UNKNOWN: keep today's routing, never park on a missing fact
    if (first.inForce !== true) return; // not an outbound-only member: unchanged routing
    if (first.linked) return;     // the coordinator uplink is up: the local CTM relays over it
    const startedAt = clock();
    let elapsed = 0;
    while (elapsed < wait) {
      await realSleep(Math.min(interval, Math.max(1, wait - elapsed)));
      elapsed = Math.max(0, clock() - startedAt);
      const next = await readState(linkState);
      if (next && next.linked) return;
    }
    throw forwardLinkDown(
      `this outbound-only member's uplink to the coordinator is not linked; the forward was not sent and will be retried`,
      { waitedMs: wait },
    );
  }

  /**
   * A BUSY local hub (`hub_busy`) refuses BEFORE dispatch, so the carrier walk would go on to the peer
   * carrier — the exact route an outbound-only member's forward must never take (`relay_actor_untrusted`).
   * For such a member the refusal becomes the same retryable park as a down uplink; any other box, and
   * any other refusal, is returned unchanged.
   */
  function keepOnUplink(error) {
    const code = error && error.detail && error.detail.code;
    if (!inForce || code !== BUSY_HUB_CODE) return error;
    return forwardLinkDown(`the local hub is busy (${String(error.message || code)}); the forward was not sent and will be retried`, { cause: code });
  }

  return { awaitReady, keepOnUplink, waitMs: wait, pollMs: interval };
}

module.exports = {
  createUplinkRoute,
  forwardLinkDown,
  FORWARD_LINK_DOWN_CODE,
  UPLINK_WAIT_MS,
  UPLINK_POLL_MS,
};

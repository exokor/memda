'use strict';

// Registration lifecycle, extracted out of oauth-proxy.js: the one
// bounded transaction that answers `POST /_admin/tokens` with kind:'lead'. The refusal paths, the
// registry-owned ticket, the abort window and the 409 codes below are the ones oauth-proxy.js has
// always run, moved verbatim -- the transaction stays whole instead of being spread across the
// request dispatcher.
//
// The seam this cluster needs from its host is the lead-token registry in ./tokens
// (registerLeadToken, beginLeadTokenRegistration, LEAD_TOKEN_REVOKED_CODE, NATIVE_TRANSPORT_MTLS) and
// nothing else: the response `res`, the parsed `registration` and the per-instance `ctx` carrying
// this server's OWN native listener are all passed IN by the caller, so this module never requires
// oauth-proxy.js back -- there is no cycle.

const tokens = require('./tokens');

// ── The TLS-ready acknowledgment of an mtls-v1 registration ─────────────────────
//
// A legacy (or routed-primary) registration is unchanged: it is synchronous, creates no listener and
// never loads the CA. An `mtls-v1` registration is the one thing that starts this transport, and it is
// acknowledged ONLY once BOTH of these are true:
//
//   1. the strict HTTPS listener is bound and ready, and
//   2. the pending registration has committed against the live registry.
//
// The order matters, and so does the ticket. Between "the registration is well formed" and "the
// listener is ready" the caller is awaiting, which is exactly when a `DELETE /_admin/tokens` can land:
// a plain revalidation would still see the token as absent (it was never live) and commit a grant the
// caller already gave up on. The registry-owned ticket fences that operation, so commit refuses with a
// bounded code and no token is created. A failed bind cancels the ticket and leaves no grant either.
//
// The OTHER half of that window: the caller can also simply GO AWAY. The supervisor's
// admin fetch has a 2s budget, and the child's TLS bind can outlive it — so an interrupted registration
// must not leave a live owner behind that the parent never learned about. The response is therefore
// watched from BEFORE the await (a `res.close` listener installed up front, not after the fact), the
// ticket is cancelled the moment the response can no longer be written, and the commit is guarded by a
// re-check on both sides of the await. Nothing is ever written to a closed response.
function _responseIsGone(res) {
  if (!res) return true;
  if (res.writableEnded) return true; // we already answered
  if (res.destroyed) return true; // the socket went away
  return false;
}

async function handleLeadTokenRegistration(res, registration, ctx) {
  const sendJson = (status, payload) => {
    // Never write on a response whose client is gone: a torn-down socket has no reader, and writing
    // would surface as an unhandled error rather than as the honest "this registration was abandoned".
    if (_responseIsGone(res)) return;
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(payload));
  };
  // The ONE refusal that is not a malformed registration is the revoked-identity
  // tombstone, and it answers 409 with a static code (never the underlying message, never a caller
  // value) from all three of this handler's exits: the synchronous branch, the ticket's entry check and
  // the ticket's commit.
  const sendRegistrationRefusal = (err) => {
    if (err && err.code === tokens.LEAD_TOKEN_REVOKED_CODE) sendJson(409, { error: tokens.LEAD_TOKEN_REVOKED_CODE });
    else sendJson(400, { error: err && err.message });
  };
  if (registration.nativeTransport !== tokens.NATIVE_TRANSPORT_MTLS) {
    // Existing synchronous contract, byte-for-byte: no listener, no CA, no await.
    try {
      const result = tokens.registerLeadToken(registration);
      sendJson(200, { token: result.token });
    } catch (err) {
      sendRegistrationRefusal(err);
    }
    return;
  }
  let ticket;
  try {
    // Validated, conflict-checked read-only against the live registry, and captured BEFORE the first
    // await: the caller's own object cannot change what commits, a malformed OR already-conflicting
    // registration never reaches the listener (no CA load, no bind), and the ticket exists before any
    // await can be interrupted.
    ticket = tokens.beginLeadTokenRegistration(registration);
  } catch (err) {
    sendRegistrationRefusal(err);
    return;
  }
  let settled = false;
  const cancelOwnTicket = () => {
    if (settled) return;
    settled = true;
    ticket.cancel();
  };
  // Installed BEFORE the await, so a disconnect that happens while the listener is still binding is
  // observed rather than discovered later as an orphaned owner.
  const onClientGone = () => {
    if (!res.writableEnded) cancelOwnTicket();
  };
  res.on('close', onClientGone);
  try {
    // Entry check: a caller that vanished before we even started has already given up on this attempt.
    if (_responseIsGone(res)) return;
    // This server's OWN controller, never another live server's.
    if (!ctx.nativeListener) {
      cancelOwnTicket();
      sendJson(503, { error: 'native_lead_listener_unavailable' });
      return;
    }
    await ctx.nativeListener.ensureReady();
    // Re-check after the await: the interruption window is exactly the one the ticket exists for.
    if (_responseIsGone(res)) return;
    // The commit is synchronous and happens while the response is still writable, so the ticket is
    // retired from the cancellation path here: from this point the grant is real and the only remaining
    // hazard is a LOST acknowledgment, which the caller (the supervisor) owns via its pending-revoke
    // obligation — the child cannot distinguish "the parent read it" from "the parent timed out".
    settled = true;
    const committed = ticket.commit();
    if (!committed.ok) {
      // A revoke/reset/cancel landed while the listener was starting, or the live revalidation found a
      // concurrent owner: no grant, and the caller is told why by bounded code only.
      sendJson(409, { error: committed.code });
      return;
    }
    sendJson(200, { token: committed.token });
  } catch (err) {
    cancelOwnTicket();
    // The bounded code stays the body's `error` (contract); the OS cause the listener reported
    // (`err.syscallCode`, e.g. EADDRINUSE) rides along as `detail` when there is one, so the caller can
    // name WHY the port was unavailable instead of only that it was.
    const code = (err && err.code) || 'native_lead_listener_unavailable';
    const detail = err && err.syscallCode;
    sendJson(503, detail ? { error: code, detail } : { error: code });
  } finally {
    // The response is no longer ours to reason about, so the listener and any unsettled ticket are
    // released here. An already-committed ticket is untouched (cancel() only moves a PENDING ticket).
    res.removeListener('close', onClientGone);
    cancelOwnTicket();
  }
}

module.exports = { handleLeadTokenRegistration };

'use strict';

// The control-channel header and the two identity probes CTM makes against the proxy's loopback port
// (`/_health`, and the authenticated admin read that proves a secret is this proxy's own).
//
// Moved VERBATIM out of lib/oauth-proxy-supervisor.js, which is at its frozen 1576-line ceiling
// (lint/file-size-freeze.json; the same sanctioned move as lib/oauth-proxy-supervisor/restart-backoff.js).
// Nothing here reads or writes the
// supervisor's module state: every input is an argument, and the supervisor requires these back under the
// same names, so no caller or test changes. The file name says what it owns -- the identity half of the
// control channel -- and the port-holder probe sits beside it (port-holder.js).

// Every supervisor CONTROL request is
// one-use. Fetch's `keepalive:false` is unrelated; the HTTP `Connection: close` header is what undici honours
// by giving the request its own closed-when-done connection. Without it the pool can hand a later control
// request the socket opened against the PREDECESSOR, which stops ACCEPTING on a handoff but keeps answering
// connections it already accepted (`closeIdleConnections()` cannot close one still serving the handoff
// response). The reuse is the mechanism that can land the native-owner replay in the draining process
// while the successor holding the port never learns the owner — it shows up as a
// `native_lead_listener_closed` followed by a 401 `native_owner_unknown`. Lifecycle traffic only: no
// dispatcher, flag or retry.
const CONTROL_HEADERS = Object.freeze({ connection: 'close' });

// The header name the admin channel authenticates with. One definition, here, beside the probe that
// sends it; the supervisor requires it back so its own admin calls cannot drift from this one.
const ADMIN_HEADER = 'X-CTM-Proxy-Admin';

// Release the body of a control response this call is not going to read, so neither a reader nor
// its socket outlives the call. Already-consumed bodies and 204/304 (`body` null) are simply nothing to do.
async function _releaseControlResponse(resp) {
  if (!resp || !resp.body || resp.bodyUsed) return;
  try { await resp.body.cancel(); } catch { /* expected: consumed, already cancelled, or the peer is gone */ }
}

// The `/_health` control request shared by the two callers wanting its parsed body (`_probeHealth`,
// `status()`). A non-ok status answers `null`; a dead proxy or malformed body THROWS, so each caller keeps its
// own meaning for that failure (a refused adoption, or `status()`'s `_lastError`).
async function _controlHealth(port, init) {
  let resp = null;
  try {
    resp = await fetch(`http://127.0.0.1:${port}/_health`, { headers: CONTROL_HEADERS, ...init });
    return resp.ok ? await resp.json() : null;
  } finally {
    await _releaseControlResponse(resp);
  }
}

/** Step 4: the health probe the adoption decision reads, with its own 2 s budget. */
async function _probeHealth(port, timeoutMs = 2000) {
  try {
    return await _controlHealth(port, { signal: AbortSignal.timeout(timeoutMs) });
  } catch (err) {
    // expected: an unreachable proxy is a refused adoption, never a thrown boot
    void err;
    return null;
  }
}

/** Step 5: the secret check -- an authenticated admin read, 200 means this secret is its own. */
async function _probeAdminSecret({ port, secret, timeoutMs = 2000 }) {
  try {
    const resp = await fetch(`http://127.0.0.1:${port}/_admin/lead-worker-picks`, {
      headers: { ...CONTROL_HEADERS, [ADMIN_HEADER]: secret },
      signal: AbortSignal.timeout(timeoutMs),
    });
    await _releaseControlResponse(resp);
    return resp.ok;
  } catch (err) {
    // expected: an unreachable proxy cannot confirm the secret; the caller falls back to a spawn
    void err;
    return false;
  }
}

/**
 * The model proxy's own restart outcome, as the
 * restore_complete row reports it (`adoption.proxy`). `reason` names the branch that ran:
 * `adopted_identity_proven_health_unconfirmed` for the adopt-on-a-missed-probe branch,
 * `spawn_refused_live_holder` when the pre-write guard found a live holder and adopted it instead,
 * `retired_foreign` when a ps-proven holder was ended, `spawn` otherwise. Nine keys -- still under
 * lib/restart-ledger.js's 10-key boundedRecordDetail cap (the reason rides beside `action`).
 *
 * Moved out of lib/oauth-proxy-supervisor.js, which is at its frozen 1576-line ceiling: every input is an
 * argument (the same sanctioned move as restart-backoff.js / port-holder.js / retire-holder.js). `adopted`
 * is the ACTIVE adoption (null while the decision is in flight or after it fell through to a spawn); the
 * previous-exit fields come from the record that spawn consumed and are null when the previous exit left
 * none -- an ADOPTED proxy never exited, so a stale exit record must not be reported as this restart's cut.
 *
 * @param {{adopted:object|null, spawnReason:string|null, runningPid:number|null, exitRecord:object|null}} args
 * @returns {{action:string, reason:string, pid:number|null, generation:number, openStreamsAtExit:number|null,
 *   handoffMs:number|null, drainForcedCuts:null, previousPid:number|null, previousExitAt:string|null}}
 */
function proxyRestartOutcome({ adopted, spawnReason, runningPid, exitRecord }) {
  if (adopted) {
    const handed = adopted.handoffMs != null;
    return {
      action: handed ? 'handoff' : 'adopt',
      reason: handed ? 'handed_off'
        : (adopted.decision === 'proxy_unconfirmed' ? 'adopted_identity_proven_health_unconfirmed' : 'adopted_compatible'),
      pid: adopted.pid,
      generation: adopted.generation,
      openStreamsAtExit: null,
      handoffMs: handed ? adopted.handoffMs : null,
      drainForcedCuts: null,
      previousPid: null,
      previousExitAt: null,
    };
  }
  return {
    action: 'spawn',
    reason: spawnReason || 'spawn',
    pid: runningPid,
    generation: 1,
    openStreamsAtExit: exitRecord ? exitRecord.openStreams : null,
    handoffMs: null,
    drainForcedCuts: null,
    previousPid: exitRecord ? exitRecord.pid : null,
    previousExitAt: exitRecord ? exitRecord.at : null,
  };
}

module.exports = {
  CONTROL_HEADERS, ADMIN_HEADER, _releaseControlResponse, _controlHealth, _probeHealth, _probeAdminSecret,
  proxyRestartOutcome,
};

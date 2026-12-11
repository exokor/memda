'use strict';

// A "create in flight" is invisible to the restart guard.
// A repo-root fleet-apply script restarted CTM 5 s
// after the operator opened the new-session modal for that box, and the create failed.
// fleet-apply polls GET /api/instance/update-gate, and the non-force POST /api/restart/ctm
// refusal both read _restartGuardSnapshot, which summarized LIVE SESSIONS ONLY.
//
// This module is the missing signal: a short, in-process lease noted by the LOCAL create
// handlers (the machine that would restart is the one that notes it -- a machine-routed
// proxy branch must never note, or a hub would block its own restart for a box's create).
// It is deliberately tiny: a clock, an expiry, and the last route/hop diagnostic.
//
// The lease is advisory only -- the guard turns it into a 409 (or a blocker row), and
// ?force=true still overrides it exactly as it overrides a live session.

// A header check cannot stop a GET:
// Any page on any site can fire a blind GET at loopback CTM (an
// <img> or a navigation from a `Referrer-Policy: no-referrer` page carries no Origin/Referer), and
// the auth cookies are SameSite=Lax, so a remotely signed-in owner's browser sends them on a
// top-level GET navigation too. A GET that arms this lease therefore hands an outside page a real
// (if temporary) write: it postpones a CTM restart by up to the lease window.
//
// `isSameOriginOrLocalRequest` is the ONE provenance predicate the GET-side callers use. It is
// composed from the repository's existing helpers (no second Origin / Sec-Fetch parser):
//   * `Sec-Fetch-Site` absent — a local CLI, hook, curl or agent tool: local, and
//   * `Sec-Fetch-Site: same-origin` — the CTM page's own `fetch()`: local, while
//   * any other value is refused. `cross-site` is a page on another site, `same-site` is another
//     port on this machine, and `none` is a browser NAVIGATION — the exact blind-GET shape above.
// `originAllowed` (lib/transport-security.js) then applies the repository's existing Origin rules:
// an absent Origin is admitted and a present one must be this request's own origin (or an allowlisted
// one), so a foreign Origin is refused and a malformed one fails closed.
//
// Residual, accepted by design: a pre-2020 browser that sends no `Sec-Fetch-*` header
// at all, from a no-referrer page, is indistinguishable from a local CLI and is admitted.
const { originAllowed } = require('./transport-security');

function isSameOriginOrLocalRequest(req) {
  const headers = req && typeof req === 'object' ? req.headers : null;
  if (!headers || typeof headers !== 'object') return false;
  const fetchSite = String(headers['sec-fetch-site'] || '').trim().toLowerCase();
  if (fetchSite && fetchSite !== 'same-origin') return false;
  return originAllowed(req).ok === true;
}

const CREATE_INTENT_LEASE_MS = 120000;

function createIntentLease({ now = Date.now, leaseMs = CREATE_INTENT_LEASE_MS } = {}) {
  let until = 0;
  let last = null; // { route, forwardedBy, at }
  return {
    note(route, forwardedBy = '') {
      const t = now();
      until = t + leaseMs;
      last = { route: String(route || ''), forwardedBy: String(forwardedBy || ''), at: t };
    },
    active() {
      return now() < until ? { ...last, untilMs: until } : null;
    },
  };
}

const processLease = createIntentLease();

/** Note an in-flight create on THIS machine. `ctxOrReq` may be an HTTP req or a WS ctx. */
function noteCreateIntent(route, ctxOrReq) {
  let forwardedBy = '';
  try {
    forwardedBy = require('./remote-machine-create').forwardedByOf(ctxOrReq) || '';
  } catch { /* expected: a hop-header read fault only loses the diagnostic field */ }
  processLease.note(route, forwardedBy);
}

/**
 * Note an in-flight create for a caller that only has a GET: the note is
 * taken only when the request is provably this machine's own page or a local non-browser caller
 * (see `isSameOriginOrLocalRequest`). A request an outside page could have caused never arms the
 * lease, so a blind cross-site GET can no longer postpone a restart. Returns whether it noted.
 */
function noteCreateIntentIfLocal(route, req) {
  if (!isSameOriginOrLocalRequest(req)) return false;
  noteCreateIntent(route, req);
  return true;
}

module.exports = {
  CREATE_INTENT_LEASE_MS,
  createIntentLease,
  isSameOriginOrLocalRequest,
  noteCreateIntent,
  noteCreateIntentIfLocal,
  activeCreateIntent: () => processLease.active(),
};

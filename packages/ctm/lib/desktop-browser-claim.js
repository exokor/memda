'use strict';

// The loopback AUTO-CLAIM.
//
// A document GET from the owner's own browser ON the CTM box proves itself from the kernel (
// lib/local-browser-proof.js): the process at the far end of the loopback TCP socket is a recognised
// browser and nothing in its parent chain is CTM, Memda or an agent session. When it does, this module
// MINTS the desktop-browser owner credential (`kind='desktop-browser'`, `paired_via_instance_id` = THIS
// machine) and sets the HttpOnly `ctm_owner_device` cookie on the response — no pairing ceremony, no
// phone, no code. The credential it writes is EXACTLY the one the pairing flow writes, so
// lib/program/owner-auth.js branch (e) admits the browser unchanged.
//
// TWO CALLERS, ONE QUESTION:
//   (1) the static GET hook (lib/api/static.js) for `/` and `/index.html`, awaited BEFORE the response
//       head is written so the Set-Cookie rides the document; and
//   (2) the route POST /api/auth/desktop-browser/claim (dispatched by lib/desktop-pairing-api.js), which
//       the client (public/js/desktop-auth-bootstrap.js) calls ONCE when an owner-gated request is
//       refused, then retries the original request ONCE.
//
// WHY THE COOKIE HELPERS MOVED HERE (from lib/desktop-pairing-api.js, their original home):
// lib/desktop-pairing-api.js DISPATCHES the claim route, so it must require THIS module; this module
// must set the SAME cookie, so it would have to require the dispatcher back — a require cycle, which
// tools/dependency-lint.js forbids (`cycleScope: ["lib/**", ...]`, baseline 0). Both helpers
// (`desktopCookie`, `requestIsHttps`) therefore live here VERBATIM and are re-exported from
// lib/desktop-pairing-api.js, so every existing importer is unchanged and there is ONE definition.
//
// FAIL-CLOSED. Every refusal — a non-loopback peer, an unsupported platform, a lookup error, a
// timeout, a non-browser, a CTM-owned process, or an unreadable store — returns `{claimed:false, reason}`
// and NEVER throws. This runs on the document path, so a fault must degrade to "the page loads,
// unclaimed", never to a 500. Refusal reasons are the vocabulary plus the store's own
// (`store_unavailable`, `lookup_failed`, `mint_failed`) — a caller only has to render `reason`.
//
// THE RAW TOKEN never leaves this module: it is not logged and never written to a JSON body. It lives
// only in the `Set-Cookie` header. The audit line records ids and the attributed pid, never the secret.

const { ownerDeviceCookieValue } = require('./program/owner-auth');
const { ingressPolicy } = require('./transport-security');
const localBrowserProof = require('./local-browser-proof');
const { createErrorSink } = require('./error-sink');

// The cookie NAME. lib/program/owner-auth.js spells it (`OWNER_DEVICE_COOKIE`, its private constant) but
// does not export it; lib/desktop-pairing-api.js's original `desktopCookie` hard-coded the same literal,
// and this module keeps that EXACT literal so the reader (`ownerDeviceCookieValue`, which parses a
// request's `Cookie` header by name) and this writer cannot disagree at runtime. Keep in step with
// lib/program/owner-auth.js `OWNER_DEVICE_COOKIE`.
const OWNER_DEVICE_COOKIE = 'ctm_owner_device';

const errorSink = createErrorSink({ name: 'desktop-browser-claim' });

function report(stage, error) {
  try {
    errorSink.report(stage, error);
  } catch { /* expected: a sink that itself throws must never become the call's verdict */ }
}

// --- test/embedder seam (mirrors lib/desktop-owner-priming.js#configure) ----------------------------
// Production passes nothing: every seam defaults to the live module (the read-pool op for reads, the
// bridged store for writes). A test injects fakes so the proof table runs with no host, no port and no
// real store.
let _deps = {
  db: null,
  dbModule: null,
  offthreadRead: null,
  authStore: null,
  pairing: null,
  selfInstanceId: null,
  getSessionPids: null,
  getMemdaPid: null,
  now: null,
  attributeLoopbackPeer: null,
  localBrowserVerdict: null,
  ctmProcessPids: null,
};

/** Test/embedder seam: SPARSE merge — a caller hands only the seams it means to replace. */
function configure(deps = {}) {
  if (deps && typeof deps === 'object') _deps = { ..._deps, ...deps };
  return _deps;
}

function _resetForTests() {
  _deps = {
    db: null,
    dbModule: null,
    offthreadRead: null,
    authStore: null,
    pairing: null,
    selfInstanceId: null,
    getSessionPids: null,
    getMemdaPid: null,
    now: null,
    attributeLoopbackPeer: null,
    localBrowserVerdict: null,
    ctmProcessPids: null,
  };
}

function _over(deps, key) {
  return deps && deps[key] !== undefined && deps[key] !== null ? deps[key] : _deps[key];
}

/** The CTM db handle, or null (fail closed). `require('../db').getDb()` is the server's one writer. */
function _db(deps) {
  const injected = _over(deps, 'db');
  if (injected) return injected;
  try {
    return require('../db').getDb();
  } catch (error) {
    report('db', error);
    return null; // REPORT: no db in this process ⇒ nothing can be claimed (fail closed)
  }
}

/** The db MODULE (for the read-pool op's `getDbPath()` routing key), or null. */
function _dbModule(deps) {
  const injected = _over(deps, 'dbModule');
  if (injected) return injected;
  try {
    return require('../db');
  } catch (error) {
    report('db-module', error);
    return null; // REPORT: no db module ⇒ the read-pool op cannot be routed (fail closed)
  }
}

/** The desktop-browser store (lib/mobile-auth-store.js). The MODULE OBJECT is load-bearing: the
 *  db-owner store-mutation bridge replaces methods ON it, so writes must go through it. */
function _store(deps) {
  const injected = _over(deps, 'authStore');
  if (injected) return injected;
  try {
    return require('./mobile-auth-store');
  } catch (error) {
    report('store', error);
    return null; // REPORT: no store ⇒ nothing can be claimed or read (fail closed)
  }
}

/** lib/desktop-pairing.js — the request-path reader and the canonical `selfInstanceId()`. */
function _pairing(deps) {
  const injected = _over(deps, 'pairing');
  if (injected) return injected;
  try {
    return require('./desktop-pairing');
  } catch (error) {
    report('pairing', error);
    return null; // REPORT: no pairing module ⇒ no reader and no self id (fail closed)
  }
}

function _attribute(deps) {
  return _over(deps, 'attributeLoopbackPeer') || localBrowserProof.attributeLoopbackPeer;
}

function _verdict(deps) {
  return _over(deps, 'localBrowserVerdict') || localBrowserProof.localBrowserVerdict;
}

function _ctmPids(deps) {
  return _over(deps, 'ctmProcessPids') || localBrowserProof.ctmProcessPids;
}

/** The pid getters `ctmProcessPids` consumes. Defaults are the module's own live accessors
 *  (server-state session PTYs + `<data dir>/memda.pid`); a caller may add the session-host pool pid. */
function _pidDeps(deps) {
  const out = {};
  const sessionPids = _over(deps, 'getSessionPids');
  if (typeof sessionPids === 'function') out.getSessionPids = sessionPids;
  const memdaPid = _over(deps, 'getMemdaPid');
  if (typeof memdaPid === 'function') out.getMemdaPid = memdaPid;
  return out;
}

/** This machine's own instance id — `paired_via`. '' means no identity ⇒ nothing to bind. */
function _selfInstanceId(deps, pairing) {
  const injected = _over(deps, 'selfInstanceId');
  try {
    if (typeof injected === 'function') return String(injected() || '').trim();
    if (injected) return String(injected).trim();
    return pairing && typeof pairing.selfInstanceId === 'function' ? String(pairing.selfInstanceId() || '').trim() : '';
  } catch (error) {
    report('self-instance-id', error);
    return ''; // REPORT: an unreadable identity names nothing ⇒ nothing can be paired via this machine
  }
}

function _now(deps) {
  const fn = _over(deps, 'now');
  return typeof fn === 'function' ? Number(fn()) : Date.now();
}

// --- the cookie helpers (moved VERBATIM from lib/desktop-pairing-api.js:56-70) -----------------------

/**
 * A request accepted on a plugin ingress socket whose trust policy
 * declares scheme 'https' is https by construction (a plaintext Unix socket), so its cookies are Secure
 * regardless of any forwarded header.
 */
function requestIsHttps(req) {
  return (ingressPolicy(req) || {}).scheme === 'https' || !!req?.socket?.encrypted || String(req?.headers?.['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase() === 'https';
}

/** The store's absolute cap in ms (90 d default), or the 90 d literal if the store is unreadable. */
function _deviceTokenAbsoluteMaxMs() {
  const store = _store({});
  try {
    if (store && typeof store.deviceTokenAbsoluteMaxMs === 'function') return Number(store.deviceTokenAbsoluteMaxMs());
  } catch (error) {
    report('absolute-max', error);
  }
  return 90 * 24 * 60 * 60 * 1000; // the store default; a fallen-back value here is inert (store still refuses at its cap)
}

/**
 * The desktop-browser owner credential cookie — HttpOnly and NOTHING else (never a JSON body, never
 * localStorage). SameSite=Strict: a foreign origin cannot ride it. Lifetime tracks the server-side
 * ABSOLUTE cap, exactly as lib/desktop-pairing-api.js's original did.
 */
function desktopCookie(token, secure, maxAgeSeconds) {
  const maxAge = Number.isFinite(Number(maxAgeSeconds))
    ? Number(maxAgeSeconds)
    : Math.floor(_deviceTokenAbsoluteMaxMs() / 1000);
  return `${OWNER_DEVICE_COOKIE}=${encodeURIComponent(token)}; HttpOnly${secure ? '; Secure' : ''}; SameSite=Strict; Path=/; Max-Age=${maxAge}`;
}

function _setCookie(req, res, token) {
  if (!res || typeof res.setHeader !== 'function' || res.headersSent) return;
  try {
    res.setHeader('Set-Cookie', desktopCookie(token, requestIsHttps(req)));
  } catch (error) {
    report('set-cookie', error); // REPORT: a torn-down response must not turn a mint into a throw
  }
}

/**
 * Loopback auto-claim. Resolves to `{claimed:boolean, reason?:string, rowId?:string}` and NEVER throws.
 *
 * Order matters: an EXISTING resolving cookie short-circuits first (so a normal page load performs no
 * kernel lookup — "a second GET creates none"), and only a request WITHOUT a resolving cookie
 * runs the proof. A cookie that is present but does not resolve (stale/foreign) is NOT trusted and
 * falls through to the proof.
 */
async function claimLocalBrowser(req, res, deps = {}) {
  const store = _store(deps);
  const pairing = _pairing(deps);
  const db = _db(deps);
  const self = _selfInstanceId(deps, pairing);
  if (!store || !pairing || !db || !self) return { claimed: false, reason: 'store_unavailable' };

  const userAgent = String((req && req.headers && req.headers['user-agent']) || '');

  // (1) already claimed? A `ctm_owner_device` cookie that resolves to a VALID desktop-browser row
  //     paired via THIS machine ⇒ nothing to do, and NOTHING written. Read off the request thread.
  const cookie = ownerDeviceCookieValue(req);
  if (cookie) {
    let row = null;
    try {
      row = await pairing.resolveDesktopTokenForRequestPath(db, cookie, {
        dbModule: _dbModule(deps),
        offthreadRead: _over(deps, 'offthreadRead'),
      });
    } catch (error) {
      report('resolve', error);
      return { claimed: false, reason: 'lookup_failed' };
    }
    if (row && String(row.kind || '') === 'desktop-browser' && String(row.paired_via_instance_id || '') === self) {
      return { claimed: false, reason: 'already_claimed', rowId: row.id };
    }
  }

  // (2) proof: attribute the loopback peer to its OS process, then run the pure verdict.
  let attribution;
  try {
    attribution = await _attribute(deps)(req);
  } catch (error) {
    report('attribute', error);
    return { claimed: false, reason: 'lookup_failed' };
  }
  if (!attribution || attribution.ok !== true) {
    return { claimed: false, reason: String((attribution && attribution.reason) || 'lookup_failed') };
  }

  let ctmPids;
  try {
    ctmPids = await _ctmPids(deps)(_pidDeps(deps));
  } catch (error) {
    report('ctm-pids', error);
    return { claimed: false, reason: 'lookup_failed' };
  }
  const verdict = _verdict(deps)(attribution.chain, { ctmPids });
  if (!verdict || verdict.ok !== true) {
    return { claimed: false, reason: String((verdict && verdict.reason) || 'not_browser') };
  }

  // (3) mint the credential (the EXISTING desktop-browser mint — no second implementation), audit, and
  //     set the cookie. Writes ride the bridged store methods on the `mobile-auth-store` module object.
  const browser = String(verdict.browser || 'Browser');
  const pid = Number(attribution.pid) || 0;
  let issued;
  try {
    issued = await store.createDesktopDeviceToken(db, {
      label: `${browser} (auto)`,
      scopes: ['read', 'respond'],
      pairedViaInstanceId: self,
      userAgent,
      nowMs: _now(deps),
    });
  } catch (error) {
    report('mint', error);
    return { claimed: false, reason: 'mint_failed' };
  }
  const rowId = issued && issued.device && issued.device.id;
  const token = issued && issued.token;
  if (!rowId || !token) return { claimed: false, reason: 'mint_failed' };

  try {
    await store.insertAudit(db, {
      deviceTokenId: rowId,
      action: 'desktop_browser_claimed',
      decision: 'allow',
      details: { event: 'desktop_browser_claimed', rowId, browser, pid },
    });
  } catch (error) {
    // REPORT: the credential is already minted — a failed audit line must not un-mint it, and must not
    // throw on the document path.
    report('audit', error);
  }

  _setCookie(req, res, token);
  return { claimed: true, rowId };
}

module.exports = {
  claimLocalBrowser,
  configure,
  _resetForTests,
  // The cookie helpers, moved here from lib/desktop-pairing-api.js (re-exported there for importers).
  desktopCookie,
  requestIsHttps,
};

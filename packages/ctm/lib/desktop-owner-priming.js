'use strict';

// The
// BOX-side RESOLVER pre-step for the desktop-browser owner credential, and "resolve before the
// sync gate" pattern.
//
// Admits a proven hub forward on a desktop row this box ALREADY holds (`lib/program/owner-auth.js`
// branch (d)). A member box that is NOT the pool coordinator has never seen the row — the page paired
// through the COORDINATOR — so without this step the owner's click on a hub page is refused on that box
// even though the coordinator knows the token. This module is the missing ASYNC half.
//
// WHY IT ATTACHES. `lib/program/owner-auth.js#ownerAuthOf` is a SYNC predicate with two callers
// and can never read the store itself: a request path must not touch the main DB
// (`lib/main-db-census.js#_guardRequestDbOp`). So the credential is resolved HERE, asynchronously,
// BEFORE the gate runs: the local row is read off the request thread through the declared read-pool op
// (`lib/desktop-pairing.js#resolveDesktopTokenForRequestPath`, read-only — no sliding renewal), and, on
// a proven forward whose row this box does not hold, the coordinator is asked ONCE under a short bounded
// timeout and the POSITIVE answer is imported through the db-owner store-mutation bridge. The verified
// row is attached as `req.ctmOwnerDevice = { row, credential, source }`; branches (d)/(e) of the gate
// read ONLY that attachment and re-check against it.
//
// The resolver NEVER decides: the synchronous gate still decides. It attaches nothing (and the gate
// refuses exactly as before) for a request with no covered credential, an unproven caller, a
// non-owner route, or a store miss. A GUARD REFUSAL or programmer error is REPORTED and rethrown —
// never folded into "no row", which is how the old blanket catch hid a request-zone violation.
//
// WIRING: `lib/remote-session-forward.js#_serveLocal` — the seam the four owner grant rows already
// dispatch through on the box, AFTER the auth wall proved the caller (`auth.proven === true`) and BEFORE
// the route's local handler reaches `ownerAuthOf`. `lib/api/programs/init/01.js` awaits it in the
// `/api/owner-questions` route row — the one owner dispatch point that is not reached through that seam.
//
// Deterministic, injected seams only (`configure({db, pairing, timeoutMs})`), so a test drives the real
// modules without a port, a server or a process environment change.

const { OWNER_DEVICE_HEADER, ownerRequestPathname, ownerDeviceCookieValue } = require('./program/owner-auth');
const { MACHINE_POOL_SOURCE } = require('./relay-peer-sources');
const { createErrorSink } = require('./error-sink');

const errorSink = createErrorSink({ name: 'desktop-owner-priming' });

// The bound on the coordinator verify. A SHORT constant: the gate is a page click, and a coordinator
// that cannot answer within this budget is treated exactly like one that said no — the gate refuses as
// before. Bounded so a hung coordinator can never stall an owner route past this.
const PRIMING_TIMEOUT_MS = 3000;

let _deps = { db: null, pairing: null, timeoutMs: PRIMING_TIMEOUT_MS, dbModule: null, offthreadRead: null };

/** Test/embedder seam: the desktop-token store, the pairing module, the timeout and the read seams. */
function configure(deps = {}) {
  if (deps && typeof deps === 'object') _deps = { ..._deps, ...deps };
  return _deps;
}

function _resetForTests() {
  _deps = { db: null, pairing: null, timeoutMs: PRIMING_TIMEOUT_MS, dbModule: null, offthreadRead: null };
}

function _pairing(deps) {
  if (deps && deps.pairing) return deps.pairing;
  if (_deps.pairing) return _deps.pairing;
  try {
    return require('./desktop-pairing');
  } catch {
    return null; // REPORT: no pairing module in this process ⇒ nothing can be primed (fail closed)
  }
}

function _db(deps) {
  if (deps && deps.db) return deps.db;
  if (_deps.db) return _deps.db;
  try {
    return require('../db').getDb();
  } catch {
    return null; // REPORT: no db in this process ⇒ nothing can be primed (fail closed)
  }
}

/**
 * The CTM db module a read-pool op is routed with (`lib/mobile-auth-store.js#_storeDbPath` reads its
 * `getDbPath()`). Lazy so nothing loads until a credential is actually resolved; a caller may inject its
 * own (`deps.dbModule`) and a test may inject `deps.offthreadRead` instead of a real pool. A null module
 * would make the store helper skip the pool and read the MAIN handle — inside the request zone — so the
 * production default is load-bearing, never an optimisation.
 */
function _defaultDbModule() {
  try {
    // eslint-disable-next-line global-require
    return require('../db');
  } catch {
    return null; // REPORT: no db module bound — the store helper falls back to the caller's handle
  }
}

/** The read-pool routing key + the test read seam, from the caller's deps over this module's. */
function _readSeams(deps) {
  const source = deps && typeof deps === 'object' ? deps : {};
  return {
    dbModule: source.dbModule || _deps.dbModule || _defaultDbModule(),
    offthreadRead: source.offthreadRead || _deps.offthreadRead || null,
  };
}

function _timeoutMs(deps) {
  const n = Number((deps && deps.timeoutMs) || _deps.timeoutMs);
  return Number.isFinite(n) && n > 0 ? n : PRIMING_TIMEOUT_MS;
}

/**
 * The route predicate, INJECTED by the caller: `lib/remote-session-forward.js#_serveLocal` passes its own
 * exported `isOwnerAssertedRoute`, so the four owner-asserted rows keep ONE definition and this module
 * never requires lib/remote-session-forward.js — the forwarder already requires this module, so that
 * require edge would be a dependency-lint cycle. With no predicate injected nothing is primed (fail
 * closed: priming is an optimisation over the old refusal, never a widening).
 */
function _isOwnerRoute(req, deps) {
  const predicate = deps && deps.isOwnerAssertedRoute;
  if (typeof predicate !== 'function') return false;
  try {
    return predicate(req && req.method, ownerRequestPathname(req)) === true;
  } catch {
    return false; // REPORT: a throwing predicate primes nothing — the gate refuses as before
  }
}

/**
 * The covered desktop credential this request carries, or '' — non-empty ONLY for a PROVEN, non-loopback
 * `machine-pool` forward on one of the four owner-asserted grant rows whose signature covered
 * `x-ctm-owner-device`. `auth.proven === true` implies the header the box reads is the value the sender
 * signed (lib/peer-sign.js presence⟺coverage), so this can never be attacker-supplied metadata.
 */
function ownerDeviceFromForward(req, deps = {}) {
  const auth = req && req.ctmAuth;
  if (!auth || auth.authenticated !== true) return '';
  if (auth.isLoopback === true) return '';
  // A desktop credential is primed only for a PROVEN pool-machine forward, matching owner-auth branch
  // (d); compared against the shared MACHINE_POOL_SOURCE, not the wider machine-principal set.
  if (auth.source !== MACHINE_POOL_SOURCE) return '';
  if (auth.proven !== true) return '';
  const raw = String(((req && req.headers) || {})[OWNER_DEVICE_HEADER] || '').trim();
  if (!raw) return '';
  if (!_isOwnerRoute(req, deps)) return '';
  return raw;
}

/**
 * The credential to resolve and the branch it belongs to, or null: (d) the COVERED header on a proven
 * forward, else (e) the HttpOnly cookie on a loopback request. A raw header on an UNPROVEN request is
 * never considered, so it can never produce an attachment.
 */
function _credentialFor(req, deps) {
  const forward = ownerDeviceFromForward(req, deps);
  if (forward) return { raw: forward, source: 'desktop-forward' };
  const auth = req && req.ctmAuth;
  if (!auth || auth.authenticated !== true || auth.isLoopback !== true) return null;
  const cookie = ownerDeviceCookieValue(req);
  if (!cookie) return null;
  return { raw: cookie, source: 'desktop-local' };
}

/**
 * ONE bounded coordinator ask, or null. The ask's own local probe is off-thread; a store fault
 * PROPAGATES (it is a real fault, not a miss). A coordinator that does not answer inside `timeoutMs`
 * is treated as "no" — the gate then refuses exactly as it did before priming existed.
 */
async function _askCoordinator(pairing, db, raw, options, timeoutMs) {
  let timer = null;
  try {
    const ask = Promise.resolve().then(() => pairing.resolveDesktopTokenWithCoordinator(db, raw, options));
    // REPORT, never swallow: a rejection that BEATS the timeout still rejects the race below and
    // propagates (a store/guard fault must never be folded into "no row"), while this handler only
    // records the LATE rejection a timeout win would otherwise leave unhandled.
    ask.catch((error) => { errorSink.report('desktop-owner-priming:coordinator-ask', error); });
    const raced = await Promise.race([
      ask,
      new Promise((resolve) => {
        timer = setTimeout(() => resolve(null), timeoutMs);
        if (timer && typeof timer.unref === 'function') timer.unref();
      }),
    ]);
    return raced || null;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * ONE bounded pre-step: resolve the request's desktop credential off the request thread and attach the
 * verified row as `req.ctmOwnerDevice`. Returns true when a row was attached, false on every no-op or
 * legitimate miss. A guard refusal or programmer error is REPORTED and rethrown — never swallowed into
 * "no row". It NEVER decides: the caller's synchronous gate still decides.
 */
async function primeOwnerDeviceRow(req, deps = {}) {
  if (!req || typeof req !== 'object') return false;
  const credential = _credentialFor(req, deps);
  if (!credential) return false;
  const pairing = _pairing(deps);
  if (typeof pairing?.resolveDesktopTokenForRequestPath !== 'function') return false;
  const db = _db(deps);
  if (!db) return false;

  const options = _readSeams(deps);
  try {
    // The read is READ-ONLY and OFF the request thread; a hit is the answer for either branch.
    let row = await pairing.resolveDesktopTokenForRequestPath(db, credential.raw, options);
    // (d) only: this box may never have seen the row — ask the coordinator ONCE, bounded, and cache a
    // positive answer through the bridged write. (e) admits only a row THIS machine paired, so a box
    // that does not hold it can never admit it — no ask.
    const isCoordinator = typeof pairing.isSelfCoordinator === 'function' && pairing.isSelfCoordinator();
    if (!row && credential.source === 'desktop-forward' && !isCoordinator) {
      row = await _askCoordinator(pairing, db, credential.raw, options, _timeoutMs(deps));
    }
    if (!row) return false;
    req.ctmOwnerDevice = { row, credential: credential.raw, source: credential.source };
    // Sliding renewal, exactly when the store would have done it inline: a bridged write, off-thread.
    try {
      const store = require('./mobile-auth-store');
      if (typeof store.desktopRenewalDue === 'function' && store.desktopRenewalDue(row)) {
        await store.renewDesktopToken(db, {
          id: row.id,
          createdAt: row.created_at,
          at: Date.now(),
          userAgent: (req.headers || {})['user-agent'] || '',
        });
      }
    } catch (error) {
      errorSink.report('desktop-owner-priming:renewal', error); // REPORT: a failed renewal never blocks the gate
    }
    return true;
  } catch (error) {
    errorSink.report('desktop-owner-priming:resolve', error);
    throw error; // RETHROW: a guard refusal / programmer error is never folded into "no row"
  }
}

/**
 * The owner-ask decide route, as the route predicate this module's own rule needs.
 * Kept HERE (not re-spelled in the bootstrap) so the decide door has ONE definition of its own path,
 * matching lib/owner-asks-decide.js#DECIDE_PATHNAME.
 */
const OWNER_ASK_DECIDE_PATH = '/api/owner-asks/decide';

function isOwnerAskDecideRoute(method, pathname) {
  return String(method || '').toUpperCase() === 'POST' && String(pathname || '') === OWNER_ASK_DECIDE_PATH;
}

/**
 * The owner-ask decide route's pre-step — the SAME resolver, with the decide predicate injected.
 * `lib/api/owner-asks.js#handleOwnerAskDecide` awaits it on the NON-uplink door, BEFORE the SYNCHRONOUS
 * gate (`decide()` -> `ownerAuthOf`), exactly as the four grant rows prime through
 * `lib/remote-session-forward.js#_serveLocal`. It attaches a row only for a proven, non-loopback,
 * non-coordinator machine-pool forward that covered `x-ctm-owner-device`; every other caller is a no-op.
 */
function primeOwnerAskDecideRow(req, deps = {}) {
  return primeOwnerDeviceRow(req, { ...deps, isOwnerAssertedRoute: isOwnerAskDecideRoute });
}

module.exports = {
  PRIMING_TIMEOUT_MS,
  configure,
  _resetForTests,
  ownerDeviceFromForward,
  primeOwnerDeviceRow,
  isOwnerAskDecideRoute,
  primeOwnerAskDecideRow,
};

// public/m/pool-failover.js
//
// The phone signs in (passkey) once per member origin, so passkeys — and the per-origin outbox — are
// pinned to a hostname. When the origin the phone is on stops answering, this module probes the other
// pool members' public origins with
// `fetch(origin + '/m/manifest.json', {mode:'cors', cache:'no-store', credentials:'omit', redirect:'error'})`
// and sends the browser to the first that answers, carrying `?poolFrom=<this instance>` so the
// receiving member can say who it took over from.
//
// It is a classic script, loaded by public/m/index.html BEFORE /m/app.js and listed in sw.js
// SHELL_ASSETS, because the whole point is that it runs while the app's own API is unreachable.
//
//   * localStorage holds ONLY the dial cache `ctm.pool.origins`
//     ([{ instanceId, displayName, origin, lastState, lastSeenAt, hub? }], last-reached first — `hub`
//     is the bounded, content-free role proof described at the bottom of this comment) and the
//     content-free presence marker `ctm.pool.outboxPending` ('1' while app.js has queued outbox
//     entries, absent otherwise — see below). Never a secret, never a token, never an entry, never a
//     machine setting (settings live on the machine).
//   * Every dependency is injectable (storage, location, fetch, confirm, setTimeout/clearTimeout,
//     AbortController, clock, DOM host), so both the boot-failure path and the banner are provable
//     without a browser. Nothing here reads Date.now() on a path a test drives: `now` is injected.
//   * Every storage access is wrapped: a private-mode or blocked localStorage returns the empty dial
//     cache and boot continues, it never throws.
//
// The cache also carries the ONE content-free hub proof a roster row published — `configured`,
// `enabled`, `revision`, `ready` and the phone-clock `verifiedAt` this phone derived from the
// backend's `row.hub.ageMs` — and nothing else. A COMPLETED anonymous CORS answer proves REACHABILITY
// only: never a role, never readiness, never authorization. So automatic failover moves the phone only to a
// recently verified hub, and otherwise says so honestly instead of presenting an unauthenticated
// origin as a backup. A wholly unconfigured (legacy) cache keeps the older behavior, LABELLED
// unverified; the per-origin sign-in requirement, the pending-outbox guard and the `?poolFrom=`
// hand-over are unchanged.
(function (root) {
  'use strict';

  var POOL_ORIGINS_KEY = 'ctm.pool.origins';
  // Boot seam. The outbox itself is private: it lives behind the private lease (IndexedDB plus a
  // leased localStorage mirror), and the boot-failure path runs BEFORE any lease exists — so it cannot
  // read the queue and `state.remoteOutbox` is always empty there. app.js therefore mirrors ONLY the
  // queue's presence into plain window.localStorage: this one key, the string '1' while entries are
  // queued, and no key at all the moment the queue empties. Never an entry, an id, a count, a command
  // or a principal — a boolean's worth of state, which is exactly what the "ask before leaving an
  // origin that still holds unsent messages" prompt needs.
  var POOL_OUTBOX_PENDING_KEY = 'ctm.pool.outboxPending';
  var PROBE_PATH = '/m/manifest.json';
  var PROBE_TIMEOUT_MS = 4000;
  var BANNER_ID = 'pool-from-banner';
  // A pool is 2-20 of the user's own machines. The cache is capped so a runaway roster
  // can never fill the 5 MB localStorage quota the outbox also lives in.
  var ORIGINS_MAX = 24;
  // A hub proof the phone cannot re-derive is only good for this long. The
  // backend projects `row.hub.ageMs` (the SERVER-clock age of the hub read); the phone converts it
  // ONCE, at remember time (`verifiedAt = now - ageMs`), never compares a hub clock with its own, and
  // never stamps `now` merely because it read a batch of rows.
  var POOL_HUB_FRESH_MS = 90000;

  // ── the cache/API seam: the ONE place an API row and a cached row are interpreted ─────────
  /**
   * Every normalizer below is pure and closes over this file's own constants — a named factory
   * only so the pool itself stays inside the file's function-size budget. The pool re-binds the
   * names it needs immediately after, to the identical function objects, so every call site and
   * every exported name below is exactly what it was.
   */
  function createPoolCacheModel() {
    function trims(value) {
      return String(value == null ? '' : value).trim();
    }

    // The one escaper. This module deliberately does not depend on the app's escAbsent esc: it runs in
    // the shell before app.js and inside a vm test.
    function poolEsc(value) {
      return String(value == null ? '' : value).replace(/[&<>"']/g, function (ch) {
        return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch];
      });
    }

    // A public origin: scheme + host (+ port), no path, no trailing slash. Anything that is not http(s)
    // is not a dial target (a blob:/data: URL would be a bug, not a member).
    function normalizePoolOrigin(value) {
      var raw = trims(value).replace(/\/+$/, '');
      var match = raw.match(/^(https?:\/\/[^/?#]+)/i);
      if (!match) return '';
      // `https://user:pass@host` carries a credential in a URL, and a host the phone cannot name is not
      // a dial target either: both are refused rather than trimmed into something that looks close.
      if (match[1].indexOf('@') !== -1) return '';
      return match[1];
    }

    // The bounded role scalars BOTH normalizers copy — the only role fields this module
    // understands. There is deliberately no field for a token, a credential, a session id, a capability
    // list, a coordinator id, an operation id, a command or an outbox entry, so nothing of that kind can
    // survive either rebuild even if a row carried it.
    function poolHubScalars(hub) {
      return {
        configured: hub.configured === true,
        enabled: hub.enabled === true,
        revision: Number.isInteger(hub.revision) && hub.revision >= 0 ? hub.revision : null,
      };
    }

    // The API-READ normalizer. Input: the `hub` block a SERVED /api/machines row carries —
    // `{configured, enabled, revision, observed:{ready}, ageMs}`. `ready` is read from the runtime
    // OBSERVATION and the proof from ONE conversion of the server's age into this phone's clock
    // (`at - ageMs`), never from a comparison of the two clocks. An absent, non-finite, non-number or
    // NEGATIVE `ageMs`, or a missing phone clock, is NOT proof: `verifiedAt` stays null, and a null stamp
    // is never fresh. The result is the cache shape — this is the ONLY place an API row is interpreted.
    function poolHubFactsFromApi(hub, at) {
      if (!hub || typeof hub !== 'object' || Array.isArray(hub)) return null;
      var observed = hub.observed && typeof hub.observed === 'object' ? hub.observed : null;
      var age = hub.ageMs;
      var now = Number(at);
      var facts = poolHubScalars(hub);
      facts.ready = observed ? (observed.ready === true ? true : (observed.ready === false ? false : null)) : null;
      // Type-strict on purpose: '30000' is not a number the backend served.
      facts.verifiedAt = (Number.isFinite(now) && now > 0 && typeof age === 'number' && Number.isFinite(age) && age >= 0 && now - age > 0)
        ? now - age : null;
      return facts;
    }

    // The CACHE normalizer — the other half, and deliberately a DIFFERENT function. Input:
    // the cache shape this module itself persisted (`{configured, enabled, revision, ready, verifiedAt}`).
    // It reads the TYPED `ready` and the stored phone stamp and nothing else: it never looks at
    // `observed`/`ageMs` (API-only extras), never re-derives a stamp and never invents one. That is what
    // makes a cache row survive being re-persisted: read -> write -> read is the same facts, field for
    // field, so a stored `ready: true` cannot silently collapse to "unknown" and empty the candidate set.
    function poolHubFactsFromCache(hub) {
      if (!hub || typeof hub !== 'object' || Array.isArray(hub)) return null;
      var facts = poolHubScalars(hub);
      facts.ready = hub.ready === true ? true : (hub.ready === false ? false : null);
      facts.verifiedAt = (typeof hub.verifiedAt === 'number' && Number.isFinite(hub.verifiedAt) && hub.verifiedAt > 0)
        ? hub.verifiedAt : null;
      return facts;
    }

    // Freshness is PROVEN, never assumed — a phone-clock stamp inside the 90 s window. A
    // stamp in the future, a stamp at/before the epoch, an absent stamp and a row with no hub facts at
    // all are all NOT fresh: this phone must not invent a hub proof for a batch read.
    function poolHubIsFresh(row, now) {
      var hub = row && row.hub;
      if (!hub) return false;
      var at = Number(now);
      var verifiedAt = Number(hub.verifiedAt);
      if (!Number.isFinite(at) || at <= 0) return false;
      if (!Number.isFinite(verifiedAt) || verifiedAt <= 0) return false;
      var age = at - verifiedAt;
      return age >= 0 && age <= POOL_HUB_FRESH_MS;
    }

    // A row this phone may move to ON ITS OWN — the box published a hub role, says it
    // is configured and enabled, its runtime observation says ready, and this phone proved that recently.
    // A configured-but-disabled or not-ready hub is deliberately NOT a candidate: "reachable" is not
    // "authorized", and a modern configured fleet never silently falls back to a plain box.
    function poolRowIsVerifiedHub(row, now) {
      var hub = row && row.hub;
      return !!(hub && hub.configured === true && hub.enabled === true && hub.ready === true && poolHubIsFresh(row, now));
    }

    // ONE cached member that is a configured hub puts the whole pool in MODERN selection —
    // from then on automatic failover may only choose a recently verified hub. `configured === false` is
    // the explicit "Legacy role not configured" answer and `hub` absent is an older peer; a cache with
    // no configured row at all keeps the legacy behavior (labelled unverified).
    function poolCacheIsModern(rows) {
      return (Array.isArray(rows) ? rows : []).some(function (row) {
        return !!(row && row.hub && row.hub.configured === true);
      });
    }

    // The modern candidate order — a hub whose LAST reach is known healthy first, then the
    // most recently reached. Every candidate keeps its own row, so the origin the phone navigates to is
    // always the exact origin that row named.
    function poolSelectHubCandidates(rows, now) {
      return (Array.isArray(rows) ? rows : [])
        .filter(function (row) { return poolRowIsVerifiedHub(row, now); })
        .sort(function (a, b) {
          var healthy = (b.lastState === 'reachable' ? 1 : 0) - (a.lastState === 'reachable' ? 1 : 0);
          if (healthy) return healthy;
          return (b.lastSeenAt - a.lastSeenAt) || a.displayName.localeCompare(b.displayName) || a.origin.localeCompare(b.origin);
        });
    }

    // The plain-language role label a roster row renders. The three legacy/degraded
    // states are DISTINCT on purpose — "no role published", "role not configured" and "hub disabled" are
    // three different facts, and only the last two are a box this phone could be promoted into.
    function poolRowRoleLabel(row, now) {
      var hub = row && row.hub;
      if (!hub) return 'legacy — no role published (unverified)';
      if (hub.configured !== true) return 'role not configured';
      if (hub.enabled !== true) return 'hub disabled';
      if (hub.ready !== true) return 'hub not ready';
      return poolHubIsFresh(row, now) ? 'verified hub' : 'hub proof stale';
    }

    // One stored row, or null. Exactly the five documented fields — a row that carries anything else
    // (a token, a secret, a session id) is rebuilt from the five — plus the bounded hub facts,
    // which are themselves rebuilt from the five fields this module understands.
    //
    // The hub half needs an EXPLICIT source, because the two shapes are not the same shape.
    //   * `{ source: 'api', at: <phone clock> }` — the row came off the wire; `ready` is the runtime
    //     observation and the proof is derived once from `hub.ageMs`.
    //   * anything else (the default, and every cache path) — the row came from the cache; `ready` and
    //     `verifiedAt` are read as stored, so a re-persist is lossless.
    function normalizePoolOriginRow(row, options) {
      var settings = options || {};
      if (!row || typeof row !== 'object') return null;
      var origin = normalizePoolOrigin(row.origin);
      if (!origin) return null;
      var clean = {
        instanceId: trims(row.instanceId),
        displayName: trims(row.displayName),
        origin: origin,
        lastState: trims(row.lastState),
        lastSeenAt: Number(row.lastSeenAt) || 0,
      };
      var hub = settings.source === 'api' ? poolHubFactsFromApi(row.hub, settings.at) : poolHubFactsFromCache(row.hub);
      if (hub) clean.hub = hub;
      return clean;
    }
    return {
      trims: trims,
      poolEsc: poolEsc,
      normalizePoolOrigin: normalizePoolOrigin,
      poolHubFactsFromApi: poolHubFactsFromApi,
      poolHubFactsFromCache: poolHubFactsFromCache,
      poolHubIsFresh: poolHubIsFresh,
      poolRowIsVerifiedHub: poolRowIsVerifiedHub,
      poolCacheIsModern: poolCacheIsModern,
      poolSelectHubCandidates: poolSelectHubCandidates,
      poolRowRoleLabel: poolRowRoleLabel,
      normalizePoolOriginRow: normalizePoolOriginRow,
    };
  }
  var cacheModel = createPoolCacheModel();
  var trims = cacheModel.trims;
  var poolEsc = cacheModel.poolEsc;
  var normalizePoolOrigin = cacheModel.normalizePoolOrigin;
  var poolHubFactsFromApi = cacheModel.poolHubFactsFromApi;
  var poolHubFactsFromCache = cacheModel.poolHubFactsFromCache;
  var poolHubIsFresh = cacheModel.poolHubIsFresh;
  var poolRowIsVerifiedHub = cacheModel.poolRowIsVerifiedHub;
  var poolCacheIsModern = cacheModel.poolCacheIsModern;
  var poolSelectHubCandidates = cacheModel.poolSelectHubCandidates;
  var poolRowRoleLabel = cacheModel.poolRowRoleLabel;
  var normalizePoolOriginRow = cacheModel.normalizePoolOriginRow;

  function poolStorage(storage) {
    if (storage) return storage;
    try {
      return typeof localStorage !== 'undefined' ? localStorage : null;
    } catch (error) {
      return null; // expected: a blocked/opaque context throws on the localStorage getter itself
    }
  }

  function readPoolOrigins(storage) {
    var store = poolStorage(storage);
    if (!store || typeof store.getItem !== 'function') return [];
    var raw = null;
    try {
      raw = store.getItem(POOL_ORIGINS_KEY);
    } catch (error) {
      return []; // HANDLE: private mode / blocked storage — the dial cache is optional, boot continues
    }
    if (!raw) return [];
    var parsed = null;
    try {
      parsed = JSON.parse(raw);
    } catch (error) {
      return []; // HANDLE: a corrupted cache is dropped, never fatal — the phone boots with no roster
    }
    if (!Array.isArray(parsed)) return [];
    // NOT `.map(normalizePoolOriginRow)`: Array#map would hand the row INDEX in as the options
    // argument, and a bare integer is not `{ source, at }`.
    return parsed.map(function (row) { return normalizePoolOriginRow(row); }).filter(Boolean).slice(0, ORIGINS_MAX);
  }

  function writePoolOrigins(storage, rows) {
    var store = poolStorage(storage);
    if (!store || typeof store.setItem !== 'function') return false;
    var clean = (Array.isArray(rows) ? rows : [])
      .map(function (row) { return normalizePoolOriginRow(row); })
      .filter(Boolean)
      .slice(0, ORIGINS_MAX);
    try {
      store.setItem(POOL_ORIGINS_KEY, JSON.stringify(clean));
    } catch (error) {
      return false; // REPORT: quota/blocked storage — the caller keeps the in-memory rows it just built
    }
    return true;
  }

  // Boot seam, read half: is there anything queued on this origin? `true` only for the presence
  // marker app.js writes; a missing key, a blocked storage or a corrupted value all mean "nothing
  // queued" so the caller can fall through to the ordinary boot. Storage is injectable.
  function readOutboxPendingMarker(storage) {
    var store = poolStorage(storage);
    if (!store || typeof store.getItem !== 'function') return false;
    var raw = null;
    try {
      raw = store.getItem(POOL_OUTBOX_PENDING_KEY);
    } catch (error) {
      return false; // HANDLE: private mode / blocked storage — boot continues as if nothing is queued
    }
    return String(raw) === '1';
  }

  // Boot seam, write half: presence only — '1' while `pending`, the key removed when not. Called
  // from every app.js outbox persist and from every path that clears the queue.
  function writeOutboxPendingMarker(storage, pending) {
    var store = poolStorage(storage);
    if (!store) return false;
    try {
      if (pending) {
        if (typeof store.setItem !== 'function') return false;
        store.setItem(POOL_OUTBOX_PENDING_KEY, '1');
      } else {
        if (typeof store.removeItem !== 'function') return false;
        store.removeItem(POOL_OUTBOX_PENDING_KEY);
      }
    } catch (error) {
      return false; // HANDLE: quota / blocked storage — the marker is an optimisation, never fatal
    }
    return true;
  }

  // Called after every successful phone /api/machines load. THIS origin is the one just reached,
  // so it is stamped `now` (and therefore sorts first: "last reached, then the next reachable"); every
  // other member keeps the lastSeenAt it already had. `self` is the phone's own manifest/machine-self
  // row — used for the display name only, never for a credential.
  //
  // The same call is the ONLY place hub facts enter the cache, and they come strictly
  // from the rows the backend just served. `verifiedAt` is this phone's clock minus the server's
  // `row.hub.ageMs` — one conversion, no comparison of the two clocks. A row that stopped publishing a
  // hub block keeps the facts this phone already held (with their old stamp, so they simply age out);
  // it never flips a configured fleet back to unverified probing just because one read was silent.
  function rememberPoolOrigins(machines, self, deps) {
    var options = deps || {};
    var at = Number(typeof options.now === 'function' ? options.now() : Date.now()) || 0;
    var store = poolStorage(options.storage);
    var previous = readPoolOrigins(store);
    var selfId = trims((self && self.instanceId) || options.selfInstanceId);
    var selfName = trims(self && (self.displayName || self.hostname));
    var selfOrigin = normalizePoolOrigin((self && machinePoolOrigin(self)) || options.origin || '');
    var reachable = {};
    var rows = [];
    var push = function (row) {
      var clean = normalizePoolOriginRow(row);
      if (!clean || reachable[clean.origin]) return;
      reachable[clean.origin] = true;
      rows.push(clean);
    };
    var lastSeenFor = function (origin) {
      var found = previous.filter(function (row) { return row.origin === origin; })[0];
      return found ? found.lastSeenAt : 0;
    };
    var previousRowFor = function (origin) {
      return previous.filter(function (row) { return row.origin === origin; })[0] || null;
    };
    // The hub facts to persist for one origin: interpreted from the row just served (API shape — the
    // only place `observed.ready`/`ageMs` are read), else the facts already cached for that exact
    // origin re-read in CACHE shape, else none. `push` then re-normalizes the finished row in cache
    // shape, which is lossless by construction.
    var hubFactsFor = function (source, origin) {
      var served = poolHubFactsFromApi(source && source.hub, at);
      if (served) return served;
      var held = previousRowFor(origin);
      return (held && poolHubFactsFromCache(held.hub)) || null;
    };
    var withHub = function (clean, source) {
      var hub = hubFactsFor(source, clean.origin);
      if (hub) clean.hub = hub;
      return clean;
    };
    if (selfOrigin) {
      push(withHub(normalizePoolOriginRow({
        instanceId: selfId, displayName: selfName, origin: selfOrigin,
        lastState: trims(self && self.health) || 'reachable', lastSeenAt: at,
      }) || {}, self));
    }
    (Array.isArray(machines) ? machines : []).forEach(function (machine) {
      if (!machine || !machine.instanceId) return;
      var origin = typeof machinePoolOrigin === 'function' ? machinePoolOrigin(machine) : '';
      if (!origin) return;
      push(withHub(normalizePoolOriginRow({
        instanceId: trims(machine.instanceId),
        displayName: trims(machine.displayName || machine.hostname || machine.url),
        origin: origin,
        lastState: trims(machine.health) || 'unknown',
        lastSeenAt: lastSeenFor(origin),
      }) || {}, machine));
    });
    rows.sort(function (a, b) {
      return (b.lastSeenAt - a.lastSeenAt) || a.displayName.localeCompare(b.displayName) || a.origin.localeCompare(b.origin);
    });
    writePoolOrigins(store, rows);
    // The caller gets exactly what was persisted — never an unbounded in-memory roster on a phone.
    return rows.slice(0, ORIGINS_MAX);
  }

  // `fetch(origin + '/m/manifest.json', { mode:'cors', cache:'no-store', credentials:'omit',
  // redirect:'error' })` with an AbortController timeout. A COMPLETED (anonymous) CORS response is the
  // reachable signal: the cross-origin read only completes because the peer's PUBLIC manifest route
  // allows the origin, and nothing about the response is inspected — no status, no header, no body.
  // A rejection, a synchronous throw, or the timeout is `false` — never a throw.
  // `mode:'cors'` is required: a no-cors request may not set a redirect mode other than 'follow', and
  // this probe must never follow one. `credentials:'omit'` keeps it credential-less (no cookie, no TLS
  // client certificate) and `redirect:'error'` keeps it on the ONE URL the mobile CSP names — CSP3
  // path matching ignores the path of a redirected response, so a followed redirect would step outside
  // the single path-restricted host-source this probe is allowed.
  // Reachability ONLY: the caller is told a boolean, never a role, a readiness, a freshness or an
  // authorization — an anonymous public route answering is not a claim that anyone may sign in there.
  //
  // This is a REACHABILITY probe and nothing else. It returns a boolean, it writes no
  // cache, and no role, readiness, freshness or authorization may ever be inferred from an answer this
  // probe never reads — which is exactly why the caller only ever asks members it has already
  // verified, and why arriving at one of them still means signing in there.
  function probeOrigin(origin, options) {
    var settings = options || {};
    var base = normalizePoolOrigin(origin);
    if (!base) return Promise.resolve(false);
    var fetchImpl = settings.fetchImpl || (typeof fetch === 'function' ? fetch : null);
    if (typeof fetchImpl !== 'function') return Promise.resolve(false);
    var setTimer = settings.setTimeoutImpl || (typeof setTimeout === 'function' ? setTimeout : null);
    var clearTimer = settings.clearTimeoutImpl || (typeof clearTimeout === 'function' ? clearTimeout : null);
    var AbortCtor = settings.AbortControllerImpl || (typeof AbortController === 'function' ? AbortController : null);
    var timeoutMs = Number(settings.timeoutMs == null ? PROBE_TIMEOUT_MS : settings.timeoutMs);
    if (!Number.isFinite(timeoutMs) || timeoutMs < 0) timeoutMs = PROBE_TIMEOUT_MS;
    var controller = AbortCtor ? new AbortCtor() : null;
    return new Promise(function (resolve) {
      var settled = false;
      var timer = null;
      var finish = function (ok) {
        if (settled) return;
        settled = true;
        if (timer != null && typeof clearTimer === 'function') clearTimer(timer);
        resolve(!!ok);
      };
      if (typeof setTimer === 'function') {
        timer = setTimer(function () {
          // The probe is cut at the timeout: an unresolved fetch is not evidence the origin is up.
          try {
            if (controller && typeof controller.abort === 'function') controller.abort();
          } catch (error) {
            /* expected: aborting a request that already settled is a no-op */
          }
          finish(false);
        }, timeoutMs);
      }
      var request = null;
      try {
        request = fetchImpl(base + PROBE_PATH, {
          mode: 'cors',
          cache: 'no-store',
          credentials: 'omit',
          redirect: 'error',
          signal: controller ? controller.signal : undefined,
        });
      } catch (error) {
        finish(false); // HANDLE: a synchronous fetch throw (blocked URL, no CORS) is "not reachable"
        return;
      }
      Promise.resolve(request).then(function (res) {
        // The response is never inspected — "it resolved at all" is the whole signal, and nothing is
        // read from it: no status, no header, no body, no cache write.
        finish(!!res);
      }, function () {
        finish(false); // HANDLE: a network error is exactly "this member does not answer"
      });
    });
  }

  // The roster markup. ONE renderer for both outcomes — "nothing answered" and "no verified hub" — so
  // the manual sign-in choice it shows is the same list either way. Every value is escaped, every row
  // keeps its exact origin, and nothing but roster text is emitted.
  function poolOriginsListHtml(rows, options) {
    var settings = options || {};
    var copy = trims(settings.copy) || 'No machine in this pool answered from this phone. These are their last known states.';
    var items = (Array.isArray(rows) ? rows : []).map(function (row) {
      var lib = globalThis.CTMMachineLabel; // The roster row names the box, never its id or dial origin
      var name = lib ? lib.nameOf(row, lib.ANOTHER) : String((row && row.displayName) || 'another machine');
      var state = row.lastState || 'unknown';
      var seen = row.lastSeenAt ? 'last seen ' + new Date(row.lastSeenAt).toLocaleString() : 'never seen';
      return '<li class="pool-origin-row" data-origin="' + poolEsc(row.origin) + '">'
        + '<span class="pool-origin-name">' + poolEsc(name) + '</span>'
        + '<span class="pool-origin-state">' + poolEsc(state + ' · ' + seen) + '</span>'
        + '<span class="pool-origin-role">' + poolEsc(poolRowRoleLabel(row, settings.now)) + '</span>'
        + '<span class="pool-origin-address">' + poolEsc(row.origin) + '</span>'
        + '</li>';
    }).join('');
    return '<div class="pool-failover-list" role="status">'
      + '<p class="pool-failover-copy">' + poolEsc(copy) + '</p>'
      + '<ul class="pool-origin-rows">' + items + '</ul>'
      + '</div>';
  }

  // The honest modern outcome — this pool HAS configured hubs, and none of them carries a
  // recent proof, so there is no automatic destination. The list is the manual choice: the phone stays
  // where it is and the user signs in to one of these origins themselves.
  function poolHubUnavailableHtml(rows, now) {
    return poolOriginsListHtml(rows, {
      now: now,
      copy: 'No hub in this pool has a recently verified readiness, so this phone will not switch '
        + 'automatically. Sign in to one of these machines directly if you want to move.',
    });
  }

  function mountPoolOriginsList(html, rows, deps) {
    var host = (deps && deps.document) || (typeof document !== 'undefined' ? document : null);
    if (!host || typeof host.getElementById !== 'function') return null;
    var node = host.getElementById('pool-failover-list');
    if (!node) return null;
    if (typeof node.innerHTML === 'string' || node.innerHTML === '') node.innerHTML = String(html);
    return node;
  }

  // Boot failure. Called by app.js when the FIRST API call of a boot does not answer (a network
  // error, or a 5xx/offline-tunnel answer from the relay):
  //   * with nothing queued, the first member that answers takes over (location.assign, carrying
  //     `?poolFrom=<this instance>`);
  //   * with unsent outbox items the switch is ASKED for first, because the outbox is per origin and
  //     would otherwise be stranded — "no" leaves the user exactly where they are;
  //   * when no member answers, the roster renders with its last-known states.
  //
  // WHICH members may be asked changed, the rest of the flow did not. In MODERN mode
  // (any cached row is a configured hub — even a disabled one, which must not make this phone fall back
  // to a plain box either) the probe list holds only recently verified, enabled, ready hubs, in
  // "known healthy, then last reached" order; if
  // that list is empty the phone renders the manual sign-in choice and navigates NOWHERE — it never
  // quietly falls back to whichever plain box happens to answer. LEGACY mode (a wholly unconfigured
  // cache) keeps the older order and behavior, labelled unverified. A probe answer is reachability
  // and nothing else: no cache field, no role and no freshness is ever upgraded from it, no credential
  // or outbox entry crosses an origin, and a "no" to the pending-outbox question ends the attempt
  // (no retry, no second origin, no replay of a queued action).
  function failoverOnBootFailure(options) {
    var settings = options || {};
    var loc = settings.location || (typeof location !== 'undefined' ? location : null);
    var rows = readPoolOrigins(settings.storage);
    var at = Number(typeof settings.now === 'function' ? settings.now() : Date.now()) || 0;
    var modern = poolCacheIsModern(rows);
    var selfOrigin = normalizePoolOrigin(settings.origin
      || (loc && (loc.origin || (loc.protocol && loc.host ? loc.protocol + '//' + loc.host : ''))) || '');
    var selfId = trims(settings.selfInstanceId);
    var others = rows.filter(function (row) { return row.origin !== selfOrigin; });
    var candidates = modern ? poolSelectHubCandidates(others, at) : others;
    if (!candidates.length) {
      if (modern) {
        // A configured pool with no recently verified hub is an honest unavailable, not a reason
        // to probe a box this phone cannot vouch for.
        var hubHtml = poolHubUnavailableHtml(rows, at);
        var renderHub = settings.renderList || function (markup, list) { return mountPoolOriginsList(markup, list, settings); };
        renderHub(hubHtml, rows);
        return Promise.resolve({
          switched: false, to: '', asked: false, reason: 'no_verified_hub', mode: 'modern', verified: false, html: hubHtml, rows: rows,
        });
      }
      return Promise.resolve({ switched: false, to: '', asked: false, reason: 'no_members', mode: 'legacy', verified: false, rows: rows });
    }
    var selfName = (rows.filter(function (row) { return row.origin === selfOrigin; })[0] || {}).displayName
      || selfOrigin || selfId;
    if (settings.hasUnsentOutbox) {
      var ask = settings.confirmImpl || (typeof confirm === 'function' ? confirm : null);
      var question = settings.confirmText
        || ('This phone has messages that have not been sent from ' + selfName + '. Switch to another machine anyway?');
      var yes = false;
      if (typeof ask === 'function') {
        try {
          yes = !!ask(question);
        } catch (error) {
          yes = false; // expected: a blocked/dismissed confirm dialog means "do not navigate away"
        }
      }
      if (!yes) {
        // The refusal is final for this attempt. Nothing is retried, no other origin is tried and
        // no queued action is replayed — the outbox stays exactly where the user left it.
        return Promise.resolve({ switched: false, to: '', asked: true, reason: 'outbox_unsent', mode: modern ? 'modern' : 'legacy', verified: false, rows: rows });
      }
    }
    var index = 0;
    var attempt = function () {
      if (index >= candidates.length) {
        var html = modern ? poolHubUnavailableHtml(rows, at) : poolOriginsListHtml(rows, { now: at });
        var render = settings.renderList || function (markup, list) { return mountPoolOriginsList(markup, list, settings); };
        render(html, rows);
        return {
          switched: false, to: '', asked: false, reason: 'no_member_answered',
          mode: modern ? 'modern' : 'legacy', verified: false, html: html, rows: rows,
        };
      }
      var row = candidates[index];
      index += 1;
      return probeOrigin(row.origin, settings).then(function (reachable) {
        if (!reachable) return attempt();
        // The probe said "this origin answered" — never more than that. The receiving member asks for
        // its own sign-in (the passkey/outbox are per origin), and this phone carries nothing across.
        var target = row.origin + '/m/?poolFrom=' + encodeURIComponent(selfId || selfOrigin);
        if (loc && typeof loc.assign === 'function') loc.assign(target);
        else if (loc) loc.href = target;
        return {
          switched: true, to: row.origin, asked: false, reason: 'switched',
          mode: modern ? 'modern' : 'legacy', verified: modern, href: target, rows: rows,
        };
      });
    };
    return Promise.resolve().then(attempt);
  }

  // `?poolFrom=<id>` on arrival: "<from name> is unreachable — switched to <this name>". Both names
  // come from the stored roster (fall back to the id), every string is escaped, and the banner mounts
  // into #pool-from-banner when the page has one.
  function showPoolFromBanner(options) {
    var settings = options || {};
    var loc = settings.location || (typeof location !== 'undefined' ? location : null);
    var search = settings.search != null ? String(settings.search) : String((loc && loc.search) || '');
    var match = search.match(/[?&]poolFrom=([^&#]*)/);
    var from = match ? decodeURIComponent(match[1].replace(/\+/g, ' ')) : '';
    if (!from) return null;
    var rows = settings.origins || readPoolOrigins(settings.storage);
    var find = function (id) {
      return rows.filter(function (row) { return row.instanceId === id; })[0] || null;
    };
    var self = settings.self || null;
    var selfId = trims((self && self.instanceId) || settings.selfInstanceId);
    var fromRow = find(from);
    var selfRow = find(selfId);
    var fromName = (fromRow && fromRow.displayName) || from;
    var selfName = (selfRow && selfRow.displayName) || trims(self && self.displayName) || selfId || trims(settings.origin);
    var text = fromName + ' is unreachable — switched to ' + selfName;
    // The banner's × (dismissal) goes through the shared store, key = the poolFrom id. Gated on the store so a
    // bare Node require (no window) still renders the exact legacy markup.
    var store = (typeof globalThis !== 'undefined' && globalThis.CtmNoticeDismiss) || null;
    if (store && typeof store.isDismissed === 'function' && store.isDismissed('pool-from', from)) {
      return { from: from, selfId: selfId, fromName: fromName, selfName: selfName, text: text, html: '', node: null };
    }
    var chrome = (typeof globalThis !== 'undefined' && globalThis.CTMSessionChrome) || null;
    var dismiss = chrome && typeof chrome.noticeDismissHtml === 'function'
      ? chrome.noticeDismissHtml({ id: 'pool-from', key: from, label: text, esc: poolEsc })
      : '';
    var html = '<div class="pool-from-banner" role="status">' + poolEsc(text) + dismiss + '</div>';
    var host = settings.document || (typeof document !== 'undefined' ? document : null);
    var node = null;
    if (host && typeof host.getElementById === 'function') {
      node = host.getElementById(BANNER_ID);
      if (node && typeof node.innerHTML === 'string') node.innerHTML = String(html);
    }
    return { from: from, selfId: selfId, fromName: fromName, selfName: selfName, text: text, html: html, node: node };
  }

  /**
   * The export object, assembled in ONE named place: everything it names is already in scope here,
   * and the value is handed to the module or the global exactly as before — one invocation, one
   * object, no other change.
   */
  function createPoolFailoverApi() {
    return {
      POOL_ORIGINS_KEY: POOL_ORIGINS_KEY,
      POOL_OUTBOX_PENDING_KEY: POOL_OUTBOX_PENDING_KEY,
      PROBE_PATH: PROBE_PATH,
      PROBE_TIMEOUT_MS: PROBE_TIMEOUT_MS,
      BANNER_ID: BANNER_ID,
      POOL_HUB_FRESH_MS: POOL_HUB_FRESH_MS,
      poolEsc: poolEsc,
      normalizePoolOrigin: normalizePoolOrigin,
      poolHubFactsFromApi: poolHubFactsFromApi,
      poolHubFactsFromCache: poolHubFactsFromCache,
      normalizePoolOriginRow: normalizePoolOriginRow,
      readPoolOrigins: readPoolOrigins,
      writePoolOrigins: writePoolOrigins,
      readOutboxPendingMarker: readOutboxPendingMarker,
      writeOutboxPendingMarker: writeOutboxPendingMarker,
      rememberPoolOrigins: rememberPoolOrigins,
      probeOrigin: probeOrigin,
      poolHubIsFresh: poolHubIsFresh,
      poolRowIsVerifiedHub: poolRowIsVerifiedHub,
      poolCacheIsModern: poolCacheIsModern,
      poolRowRoleLabel: poolRowRoleLabel,
      poolOriginsListHtml: poolOriginsListHtml,
      poolHubUnavailableHtml: poolHubUnavailableHtml,
      failoverOnBootFailure: failoverOnBootFailure,
      showPoolFromBanner: showPoolFromBanner,
    };
  }
  var out = createPoolFailoverApi();
  if (typeof module === 'object' && module.exports) module.exports = out;
  else root.CtmPoolFailover = out;
})(typeof window !== 'undefined' ? window : this);

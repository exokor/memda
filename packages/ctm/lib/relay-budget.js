'use strict';

// The relay BYTE BUDGET — the one admission
// decision every relay leg passes through, on BOTH sides.
//
//   * The SENDER (lib/peer-transport/parts/01-note-socket.js, through lib/peer-relay-count.js) asks
//     `admit({side:'send'})` before it dials: a `never` feature or an exhausted `budget` feature is
//     refused with `relay_policy_refused`, and no fetch call is made.
//   * The RECEIVER (lib/plugin-ingress.js) asks `admit({side:'ingress'})` before it hands a relay
//     request on: a refused route is answered 403 from the headers alone.
//
// The budget is per box, per feature, per UTC DAY, summed from the PERSISTED ledger rows with
// `via:'relay'` — a restart never resets it. The ledger is the same lib/peer-traffic-accounting
// store the alert reads, so there is exactly ONE byte store.
//
// Credits are reserved SYNCHRONOUSLY: `admit` checks and reserves `bodyBytes` in one turn, so N
// concurrent admits for one feature can never overshoot the daily cap (the meta-test drives 200 of
// them). A reservation is released once the ledger has the bytes (the sender releases right after the
// request body is counted) or, as a safety net for a caller that never releases, by a TTL timer.

const registry = require('./relay-budget-registry');
const accounting = require('./peer-traffic-accounting');
const flags = require('./env-flags');

/** The refusal reasons. Never invent a new one on a request path. */
const REASONS = Object.freeze({
  NEVER: 'relay_policy_never',
  EXHAUSTED: 'relay_budget_exhausted',
  DEV: 'relay_policy_dev_instance',
  SELF: 'relay_self_dial',
});

// A reservation a caller never releases is dropped after this long: a dial is bounded by its own
// deadlines, so nothing legitimate holds a reservation for five minutes.
const RESERVATION_TTL_MS = 5 * 60_000;
// `skips()` is bounded: 64 rows is more than enough to name every feature/reason pair.
const SKIP_LIMIT = 64;

/** The UTC-midnight instant of the day `nowMs` falls in (the day boundary). */
function _startOfUtcDay(nowMs) {
  const d = new Date(nowMs);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
}

/** The hostname of a `host`/`host:port`/`scheme://host...` string, lowercase, or ''. */
function _hostnameOf(host) {
  let raw = String(host === undefined || host === null ? '' : host).trim().toLowerCase();
  if (!raw) return '';
  raw = raw.replace(/^[a-z][a-z0-9+.-]*:\/\//, '').split('/')[0];
  if (raw.startsWith('[')) {
    const end = raw.indexOf(']');
    return end === -1 ? raw : raw.slice(1, end);
  }
  const colon = raw.lastIndexOf(':');
  return colon === -1 ? raw : raw.slice(0, colon);
}

/** True when `hostname` IS one of `hosts` or a host UNDER it (the same relay rule classifyDialUrl uses). */
function _hostMatches(hostname, hosts) {
  for (const entry of Array.isArray(hosts) ? hosts : []) {
    const candidate = String(entry || '').toLowerCase();
    if (!candidate) continue;
    if (hostname === candidate || hostname.endsWith(`.${candidate}`)) return true;
  }
  return false;
}

/** Map one ledger `stream` to its feature: an ingress span is `ingress:<feature>`, else a dial purpose. */
function _featureForStream(stream) {
  const value = String(stream === undefined || stream === null ? '' : stream);
  if (value.startsWith('ingress:')) return value.slice('ingress:'.length) || 'ingress-other';
  return registry.featureForPurpose(value).feature;
}

// Defaults for a process that never ran the boot wiring below: an instance marked
// `CTM_DEV_INSTANCE=1` (the mark tools/dev.sh exports, read through the ONE reader lib/env-flags.js) is
// a dev instance, and a process with no identity installed claims no own relay host.
// `server/init/03.js` calls `configureRelayBudget()` with the real predicates — its role
// (`lib/instance-role.js`) and its own relay origins (`lib/peer-identity.js` through
// `lib/member-dial-candidates.js`'s ONE relay rule) — so this module never requires the identity / boot
// cluster itself (tools/test-reach-lint.js: db.js's forward closure would grow by ten files).
function _defaultIsDevRole() {
  return flags.ctmDevInstance();
}

function _noOwnRelayHosts() {
  return [];
}

/**
 * Build one budget. Every dependency is injectable so a unit test drives the whole decision with fakes.
 *
 * @param {object} [options]
 * @param {{rollup: Function}} [options.ledger] the persisted byte ledger (must expose `rollup`)
 * @param {object} [options.registry] the feature registry (defaults to lib/relay-budget-registry.js)
 * @param {() => number} [options.nowMs] the clock
 * @param {() => boolean} [options.isDevRole] a dev instance never sends a `budget` feature
 * @param {() => string[]} [options.ownRelayHosts] this box's own relay hostnames (self-dial refusal)
 * @param {(line: string) => void} [options.log] the skip logger (one line per feature/reason/UTC hour)
 * @param {() => boolean} [options.enabled] the CTM_RELAY_BUDGET switch (default ON)
 */
function createRelayBudget({
  ledger = accounting,
  registry: reg = registry,
  nowMs = Date.now,
  isDevRole = _defaultIsDevRole,
  ownRelayHosts = _noOwnRelayHosts,
  log = console.log,
  enabled = () => flags.relayBudgetEnabled(),
} = {}) {
  const reservations = new Map(); // feature -> in-flight reserved bytes
  const skipRows = new Map(); // `${feature}\u0000${reason}` -> { feature, reason, count, lastAt }
  const lastLoggedHour = new Map(); // `${feature}\u0000${reason}` -> UTC hour key already logged
  const releaseTimers = new Set();

  function _enabled() {
    try {
      return enabled() !== false;
    } catch {
      return true; // expected: an unreadable switch keeps the default (ON) rather than opening the relay
    }
  }

  function _safeHosts() {
    try {
      return ownRelayHosts() || [];
    } catch {
      return []; // expected: an unreadable own-host list refuses no self-dial rather than throwing
    }
  }

  /** The RELAY bytes this feature has already moved today (UTC), from the persisted ledger. */
  function usedToday(feature) {
    try {
      const rows = ledger.rollup({ sinceMs: _startOfUtcDay(nowMs()), by: ['stream', 'via'] });
      let total = 0;
      for (const row of Array.isArray(rows) ? rows : []) {
        if (!row || row.via !== 'relay') continue;
        if (_featureForStream(row.stream) !== feature) continue;
        total += Number(row.bytes) || 0;
      }
      return total;
    } catch {
      return 0; // expected: an unreadable ledger is zero used bytes; `never` still refuses below
    }
  }

  /** Drop `bytes` of the feature's reservation (idempotent; a no-op once nothing is reserved). */
  function release(feature, bytes) {
    const current = reservations.get(feature) || 0;
    const next = current - (Number(bytes) || 0);
    if (next > 0) reservations.set(feature, next);
    else reservations.delete(feature);
  }

  /** A safety net for a caller that never releases: drop this reservation after the TTL. */
  function _armRelease(feature, bytes) {
    try {
      const timer = setTimeout(() => release(feature, bytes), RESERVATION_TTL_MS);
      if (timer && typeof timer.unref === 'function') timer.unref();
      releaseTimers.add(timer);
    } catch {
      /* expected: no timer available ⇒ the explicit release (or the next admit) is the only path */
    }
  }

  /** Record a skip and log ONCE per (feature, reason, UTC hour). Never throws. */
  function _skip(feature, reason, side, peerId, bytes) {
    try {
      const at = nowMs();
      const key = `${feature}\u0000${reason}`;
      let row = skipRows.get(key);
      if (!row) {
        if (skipRows.size >= SKIP_LIMIT) return;
        row = { feature, reason, count: 0, lastAt: 0 };
        skipRows.set(key, row);
      }
      row.count += 1;
      row.lastAt = at;
      const hourKey = new Date(at).toISOString().slice(0, 13); // `YYYY-MM-DDTHH` in UTC
      if (lastLoggedHour.get(key) === hourKey) return;
      lastLoggedHour.set(key, hourKey);
      log(`[relay-budget] skip feature=${feature} reason=${reason} side=${side} peer=${peerId || '-'} bytes=${bytes}`);
    } catch {
      /* expected: skip reporting is diagnostics and must never fail the admission it describes */
    }
  }

  /**
   * The ONE admission decision.
   *
   * @param {{purpose?: string, host?: string, bodyBytes?: number, side?: 'send'|'ingress',
   *   method?: string, pathname?: string, isUpgrade?: boolean, peerId?: string}} [input]
   * @returns {{ok: true, feature: string, release?: Function} | {ok: false, feature: string, reason: string}}
   */
  function admit(input = {}) {
    const side = input.side === 'ingress' ? 'ingress' : 'send';
    const peerId = String(input.peerId || '');
    const feature = side === 'ingress'
      ? reg.featureForIngressRoute(input.method, input.pathname, input.isUpgrade === true).feature
      : reg.featureForPurpose(input.purpose).feature;
    const row = reg.featureByName(feature) || reg.featureForPurpose(feature);
    const bytes = Math.max(0, Number(input.bodyBytes) || 0);

    // 1. Disabled: admit everything, count nothing (the flag is the off switch, not a policy).
    if (!_enabled()) return { ok: true, feature };

    // 2. A dial to this box's OWN relay host never happens over the relay.
    const hostname = _hostnameOf(input.host);
    if (hostname && _hostMatches(hostname, _safeHosts())) {
      _skip(feature, REASONS.SELF, side, peerId, bytes);
      return { ok: false, feature, reason: REASONS.SELF };
    }

    // 3. `allow`: interactive traffic is never refused (it is counted and alerted on).
    if (row.relay === 'allow') return { ok: true, feature };

    // 4. `never`: refuse outright, whatever the day's usage.
    if (row.relay !== 'budget') {
      _skip(feature, REASONS.NEVER, side, peerId, bytes);
      return { ok: false, feature, reason: REASONS.NEVER };
    }

    // 5. A dev instance never sends a `budget` feature over the relay.
    let devRole = false;
    try {
      devRole = isDevRole() === true;
    } catch {
      devRole = false; // expected: an unreadable role is not a dev instance
    }
    if (devRole) {
      _skip(feature, REASONS.DEV, side, peerId, bytes);
      return { ok: false, feature, reason: REASONS.DEV };
    }

    // 6. `budget`: synchronous check-and-reserve, so concurrent admits cannot overshoot the cap.
    const limit = Number(row.dailyBytes) || 0;
    const used = usedToday(feature);
    const reserved = reservations.get(feature) || 0;
    if (used + reserved + bytes > limit) {
      _skip(feature, REASONS.EXHAUSTED, side, peerId, bytes);
      return { ok: false, feature, reason: REASONS.EXHAUSTED };
    }
    reservations.set(feature, reserved + bytes);
    if (bytes > 0) _armRelease(feature, bytes);
    return { ok: true, feature, release: () => release(feature, bytes) };
  }

  /** The bounded skip report, most recent first: `[{ feature, reason, count, lastAt }]`. */
  function skips() {
    return [...skipRows.values()]
      .map((row) => ({ feature: row.feature, reason: row.reason, count: row.count, lastAt: row.lastAt }))
      .sort((a, b) => b.lastAt - a.lastAt);
  }

  /** Test seam: forget every reservation, skip row and timer. */
  function _resetForTests() {
    reservations.clear();
    skipRows.clear();
    lastLoggedHour.clear();
    for (const timer of releaseTimers) {
      try {
        clearTimeout(timer);
      } catch {
        /* expected: a timer already fired has nothing left to clear */
      }
    }
    releaseTimers.clear();
  }

  return { admit, usedToday, skips, release, _resetForTests };
}

let processBudget = null;

/** The process-wide budget every sender/receiver call site asks (lazily built, never a second store). */
function getRelayBudget() {
  if (!processBudget) processBudget = createRelayBudget();
  return processBudget;
}

/**
 * Boot wiring (`server/init/03.js`, the `configureIngressClaimedPeerReader` idiom): install the
 * process budget with THIS box's identity — its role and its own relay origins — resolved where
 * identity belongs rather than inside the budget module. Called once per process, during boot, before
 * any relay dial or ingress listener can ask for an admission; a process that never boots (a unit
 * test, a script) keeps the conservative defaults above.
 *
 * @param {object} [options] see `createRelayBudget`
 * @returns {object} the installed budget
 */
function configureRelayBudget(options) {
  processBudget = createRelayBudget(options);
  return processBudget;
}

/** Test seam: install a private budget (or `null` to drop back to the lazy singleton). */
function _setRelayBudgetForTests(budget) {
  processBudget = budget || null;
}

module.exports = { createRelayBudget, configureRelayBudget, getRelayBudget, _setRelayBudgetForTests, REASONS };

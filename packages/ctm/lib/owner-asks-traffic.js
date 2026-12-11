'use strict';

// The `traffic` owner-ask PRODUCER, in its own leaf module — the inbox card for a
// relay rate that just went sharp, the 80%/90% pre-cap pace steps and the exhaustion projection
// plus one card per budget-exhausted feature per UTC day (the `relay_budget_exhausted` skip).
//
// Why a leaf: lib/owner-asks.js sits at the 1500-line cap (tools/file-size-lint.js) with no freeze
// entry, so it gains only a require/re-export and a one-line hook — the same reason
// lib/owner-asks-permission.js and lib/owner-asks-machine-join.js exist. This module requires the
// verdict READER (lib/relay-traffic-alert.js) and the budget (`lib/relay-budget.js`) but nothing from
// the ask/outbox cluster, so it adds no load-order edge to that widely-reached file.
//
// The producer reads the LAST v2 verdict the runner published (`alert.getRelayAlerts()`), so it never
// evaluates on the request path and never touches the ledger itself. Times are rendered in the fixed
// display timezone below (`PACIFIC_TZ`), never UTC.

const flags = require('./env-flags');
const alert = require('./relay-traffic-alert');

const PACIFIC_TZ = 'America/Los_Angeles';
const GIB = 1024 ** 3;
const TITLE_MAX = 160;
const DETAIL_MAX = 400;

// One shared Pacific formatter (Intl is not free to construct per call).
const PT_FORMAT = new Intl.DateTimeFormat('en-US', {
  timeZone: PACIFIC_TZ, month: 'short', day: 'numeric', year: 'numeric',
  hour: 'numeric', minute: '2-digit', timeZoneName: 'short',
});

function _text(value, max = DETAIL_MAX) {
  return value === undefined || value === null ? '' : String(value).slice(0, max);
}

/** An instant in Pacific time (`Dec 16, 2026, 9:00 AM PST`), or '' for a missing/invalid one. */
function _ptStamp(ms) {
  const at = Number(ms);
  if (!Number.isFinite(at)) return '';
  try {
    return PT_FORMAT.format(new Date(at));
  } catch {
    return ''; // expected: an unsupported zone/platform yields no stamp rather than throwing in a frame build
  }
}

/** A byte count as GiB with one decimal (`6.1 GiB`). */
function _gib(bytes) {
  return `${(Number(bytes) / GIB).toFixed(1)} GiB`;
}

/** The default budget-skip reader: the process budget, or [] when it is not reachable. */
function _defaultSkips() {
  try {
    return require('./relay-budget').getRelayBudget().skips();
  } catch {
    return []; // expected: an unbuilt budget is "no exhausted features", never a thrown frame build
  }
}

/** True when `fingerprint` was dismissed (the store hides it for the whole episode). */
function _dismissed(store, fingerprint) {
  try {
    return !!(store && typeof store.isDismissed === 'function' && store.isDismissed(fingerprint));
  } catch {
    return false; // expected: a store fault shows the ask rather than hiding it forever
  }
}

/** The one ask shape every kind here shares. */
function _ask({ id, machine, machineName, title, detail, createdAt, ref }) {
  return {
    id,
    kind: 'traffic',
    machine,
    machineName,
    sessionId: '',
    sessionLabel: '',
    title: _text(title, TITLE_MAX),
    detail: _text(detail, DETAIL_MAX),
    createdAt,
    expiresAt: null,
    dismissible: true,
    actions: ['open', 'dismiss'],
    ref,
  };
}

/** The rise card: the rate, the rule and the top producer, named. */
function _riseAsk(rise, machine, machineName, at) {
  const top = Array.isArray(rise.top) ? rise.top : [];
  const topFeature = top.length ? _text(top[0].feature, 120) : '';
  const topPeer = top.length ? _text(top[0].peerId, 200) : '';
  const from = topFeature ? (topPeer ? `${topFeature} from ${topPeer}` : topFeature) : 'an unnamed producer';
  const rule = rise.rule === 'absolute' ? 'above the 1 GiB/h floor' : `${rise.threshold ? _gib(rise.threshold) : ''}/h baseline`;
  return _ask({
    id: `traffic:${rise.fingerprint}`,
    machine,
    machineName,
    title: `Relay traffic ${_gib(rise.bytesPerHour)}/h on ${machineName} — top: ${from}`,
    detail: `This box is moving ${_gib(rise.bytesPerHour)}/h over the relay, ${rule}. `
      + `Top producer: ${from}.`,
    createdAt: at,
    ref: {
      rule: rise.rule,
      bytesPerHour: rise.bytesPerHour,
      threshold: rise.threshold,
      top: top.map((entry) => ({ feature: entry.feature, peerId: entry.peerId, bytes: entry.bytes })),
      usedPct: null,
      resetAt: null,
    },
  });
}

/** One card per reached pace step (80/90) and, when no step is reached, the projection card. */
function _paceAsks(pace, machine, machineName, at) {
  const reset = _ptStamp(Date.parse(pace.resetAt || ''));
  const base = { rule: pace.rule, bytesPerHour: null, threshold: null, top: [], usedPct: pace.usedPct, resetAt: pace.resetAt || null };
  const out = [];
  for (const step of Array.isArray(pace.steps) ? pace.steps : []) {
    out.push(_ask({
      id: `traffic:pace|${pace.resetAt || ''}|${step}`,
      machine,
      machineName,
      title: `Relay cap ${pace.usedPct}% used on ${machineName} — resets ${reset}`,
      detail: `The 30-day relay quota is ${pace.usedPct}% used (step ${step}%); it resets ${reset}.`,
      createdAt: at,
      ref: { ...base, step },
    }));
  }
  if (!out.length && pace.rule === 'projection') {
    const exhaust = _ptStamp(Date.parse(pace.projectedExhaustAt || ''));
    out.push(_ask({
      id: `traffic:pace|${pace.resetAt || ''}|projection`,
      machine,
      machineName,
      title: `Relay cap ${pace.usedPct}% used on ${machineName} — projected to run out ${exhaust}`,
      detail: `At the current rate the relay quota runs out ${exhaust}, before it resets ${reset}.`,
      createdAt: at,
      ref: { ...base, step: null },
    }));
  }
  return out;
}

/** One card per budget-exhausted feature per UTC day. */
function _budgetAsks(skips, machine, machineName, at) {
  const day = new Date(at).toISOString().slice(0, 10);
  const out = [];
  for (const row of Array.isArray(skips) ? skips : []) {
    if (!row || row.reason !== 'relay_budget_exhausted') continue;
    const feature = _text(row.feature, 120) || 'unnamed';
    out.push(_ask({
      id: `traffic:budget|${feature}|${day}`,
      machine,
      machineName,
      title: `Relay budget exhausted for ${feature} on ${machineName}`,
      detail: `${feature} was refused ${Number(row.count) || 0} relay request(s) today (last ${_ptStamp(row.lastAt)}).`,
      createdAt: at,
      ref: { rule: 'budget', feature, count: Number(row.count) || 0, lastAt: Number(row.lastAt) || 0, usedPct: null, resetAt: null },
    }));
  }
  return out;
}

/**
 * The `traffic` producer — legacy array shape (the `sources` adapter contract lib/owner-asks.js
 * reads). Every dependency is injectable so a unit test drives it with fakes and no runner, port or
 * clock. `enabled` (default: `CTM_RELAY_TRAFFIC_ALERT` read through the one flag seam) off means NO
 * card at all — the fix for the previously-inert flag.
 *
 * @param {{ machine?: string, machineName?: string, nowMs?: number, env?: object,
 *   state?: object, store?: object, skips?: Array<object>, enabled?: boolean }} [deps]
 * @returns {Array<object>} the ask items
 */
function trafficAsks({ machine = '', machineName = '', nowMs = Date.now(), env, state, store, skips, enabled } = {}) {
  const on = enabled === undefined ? flags.relayTrafficAlertEnabled(env) : enabled !== false;
  if (!on) return [];
  const at = Number.isFinite(nowMs) ? nowMs : Date.now();
  const verdict = state === undefined ? alert.getRelayAlerts() : state;
  const dismissStore = store === undefined ? alert.getDismissalStore() : store;
  const budgetSkips = skips === undefined ? _defaultSkips() : skips;

  const items = [];
  const keep = (item) => { if (!_dismissed(dismissStore, item.id.slice('traffic:'.length))) items.push(item); };

  const rise = verdict && verdict.rise ? verdict.rise : null;
  if (rise && rise.fingerprint) keep(_riseAsk(rise, machine, machineName, at));

  const pace = verdict && verdict.pace ? verdict.pace : null;
  if (pace) for (const item of _paceAsks(pace, machine, machineName, at)) keep(item);

  for (const item of _budgetAsks(budgetSkips, machine, machineName, at)) keep(item);
  return items;
}

module.exports = { trafficAsks, PACIFIC_TZ };

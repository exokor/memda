'use strict';

// The ONE
// lead-chain clock that attributes the time a create spends inside `providerMs`, and the ONE
// `[create-lead]` line built from it. Created/printed by prepared.js; spanned by resolveSubagentPick
// and prepareLeadWorkerProxy, which read it as `clock`.
// A SPAN is not a delta since the previous mark: `span(key, v)` records its OWN start (when called)
// and end (when `v` settled), so the time NOT inside any await -- the steps no span itemised --
// is exactly `gapMs`; a key never spanned reads -1. Pure: no message/session/socket/env is read.

const UNMARKED = -1;
const LEAD_CHAIN_KEYS = Object.freeze([ // the nine spans, in the ORDER the line prints them
  // resolveSubagentPick: the delegate-prefs read (or mirror fold), resolveRoute, the origin verdict.
  'pickReadMs', 'routeMs', 'originMs',
  // prepareLeadWorkerProxy: health, route push (routed only), prior-owner revoke (prior owner only),
  // settingsClient.prepare, registerLeadToken, setSessionLeadToken.
  'proxyHealthMs', 'routePushMs', 'revokeMs', 'settingsMs', 'tokenRegisterMs', 'tokenPersistMs',
]);

/** A number or -1; a scalar as text, anything else ''. Never throws. The two line coercions. */
const _number = (value) => (typeof value === 'number' && Number.isFinite(value) ? value : UNMARKED);
const _text = (value) => (typeof value === 'string' ? value : (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') ? String(value) : '');

/**
 * A monotonic SPAN clock; every value is rounded to whole ms. `span(key, v)` records `[now() at
 * call, now() when v settled]` and returns a promise of the same value, rethrowing the same
 * rejection (an unknown key throws a `TypeError`). `fields()` is the nine LEAD_CHAIN_KEYS in order
 * plus `chainMs` and `gapMs` = `chainMs` minus Σ(spans that ran). @param {{ now?: => number }} [opts]
 */
function createLeadChainClock(opts) {
  const source = opts && typeof opts === 'object' ? opts : {};
  const now = typeof source.now === 'function' ? source.now : () => performance.now();
  const spans = new Map();
  let first = null; let last = null; let pick = ''; let originCache = '';
  const record = (key, start, end) => {
    spans.set(key, Math.round(end - start));
    if (first === null || start < first) first = start; if (last === null || end > last) last = end;
  };
  return {
    span(key, valueOrPromise) {
      if (!LEAD_CHAIN_KEYS.includes(key)) throw new TypeError(`Unknown lead chain span key: ${String(key)}`);
      const start = now();
      const settle = () => record(key, start, now());
      return Promise.resolve(valueOrPromise).then((value) => { settle(); return value; }, (error) => { settle(); throw error; });
    },
    setPick(kind) { pick = kind === undefined || kind === null ? '' : String(kind); },
    pick() { return pick; },
    // The origin read's cache state for this create (hit|stale|miss|none), or '' when
    // no routed pick resolved. Additive to `pick` -- it is a scalar on the line, not a span.
    setOriginCache(value) { originCache = value === undefined || value === null ? '' : String(value); },
    originCache() { return originCache; },
    used() { return spans.size > 0; },
    fields() {
      const fields = {}; let sum = 0;
      for (const key of LEAD_CHAIN_KEYS) {
        const value = spans.has(key) ? spans.get(key) : UNMARKED;
        fields[key] = value; if (value !== UNMARKED) sum += value;
      }
      fields.chainMs = spans.size === 0 ? UNMARKED : Math.round(last - first);
      fields.gapMs = fields.chainMs === UNMARKED ? UNMARKED : Math.round(fields.chainMs - sum);
      return fields;
    },
  };
}

// No behavior change: a create with no clock (every existing harness) is measured with this.
// `span` preserves `await v`'s own semantics -- same value, same rejection -- but records nothing,
// so `used()` is false and no line is printed.
const NOOP_LEAD_CHAIN_CLOCK = Object.freeze({
  // Promise.resolve's OWN rule (identity for a native promise), so `await noop.span(k, v)` costs
  // exactly what `await v` cost before this module existed.
  span: (key, valueOrPromise) => (valueOrPromise && typeof valueOrPromise.then === 'function' ? valueOrPromise : Promise.resolve(valueOrPromise)),
  setPick() {}, pick: () => '', setOriginCache() {}, originCache: () => '', used: () => false,
  fields: () => ({ ...Object.fromEntries(LEAD_CHAIN_KEYS.map((key) => [key, UNMARKED])), chainMs: UNMARKED, gapMs: UNMARKED }),
});

/** The clock when it can record spans, else the no-op — so a call site never has to branch. */
const orNoop = (clock) => (clock && typeof clock.span === 'function' ? clock : NOOP_LEAD_CHAIN_CLOCK);

/** The ONE `[create-lead]` line: the prefix, `pick=<kind>` and `originCache=<state>`, then the nine
 *  LEAD_CHAIN_KEYS in order, then chainMs and gapMs. NEVER throws — a create's own measurement must
 *  never fail the create.
 *  @param {{ id?: string, agent?: string, clock?: object }} [r] */
function formatLeadChainLine(r) {
  const source = r && typeof r === 'object' ? r : {};
  const clock = source.clock && typeof source.clock.fields === 'function' ? source.clock : NOOP_LEAD_CHAIN_CLOCK;
  let values = {}; let pick = ''; let originCache = '';
  try {
    values = clock.fields() || {};
    pick = typeof clock.pick === 'function' ? clock.pick() : '';
    originCache = typeof clock.originCache === 'function' ? clock.originCache() : '';
  } catch { /* expected: a malformed clock degrades to the -1 line, never a failed create */ }
  let line = `[create-lead] id=${_text(source.id).slice(0, 8)} agent=${_text(source.agent) || '-'}`
    + ` pick=${_text(pick) || '-'} originCache=${_text(originCache) || '-'}`;
  for (const key of LEAD_CHAIN_KEYS) line += ` ${key}=${_number(values[key])}`;
  return `${line} chainMs=${_number(values.chainMs)} gapMs=${_number(values.gapMs)}`;
}

module.exports = { LEAD_CHAIN_KEYS, createLeadChainClock, NOOP_LEAD_CHAIN_CLOCK, orNoop, formatLeadChainLine };

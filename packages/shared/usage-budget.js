'use strict';

// This module is deliberately observational.  It owns no state and exposes no
// admission, reservation, or dispatch decision.
const { decimalAdd, decimalSubtract, decimalMultiply, decimalDivide } = require('./usage-pricing');
const { reduceUsageObservations } = require('./usage-accounting');

const SCOPES = new Set(['prompt_tree', 'session', 'project', 'route', 'model']);
const PERIODS = new Set(['lifetime', 'fixed_interval', 'calendar_day', 'month']);
const VIEWS = new Set(['latest_recorded', 'original_estimate', 'explicit_reprice', 'provider_reported']);
const BASES = new Set(['model_estimate', 'api_equivalent_estimate', 'configured_model_estimate', 'list_estimate', 'local_token_fee_estimate', 'provider_reported', 'token']);
const CONTROL = /(?:enforc|reserv|dispatch|thrott|cancel|approval|alert|commitment)/i;
const ISO_ZONE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/;

function text(value, field, max = 160) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > max || /[\u0000-\u001f\u007f]/.test(value)) throw new TypeError(`invalid ${field}`);
  return value.trim();
}
function money(value, field = 'amount', nonnegative = true) {
  try {
    // decimal helpers validate canonical finite strings.  Adding zero also
    // returns their canonical rendering without exporting their parser.
    const out = decimalAdd(value, '0');
    if (nonnegative && out.startsWith('-')) throw new RangeError();
    return out;
  } catch { throw new TypeError(`invalid ${field}`); }
}
function compareMoney(a, b) { const delta = decimalSubtract(a, b); return delta === '0' ? 0 : delta.startsWith('-') ? -1 : 1; }
function sumMoney(values) { return values.reduce((total, value) => decimalAdd(total, value), '0'); }
function instant(value, field) {
  if (typeof value !== 'string' || !ISO_ZONE.test(value) || Number.isNaN(Date.parse(value))) throw new TypeError(`invalid ${field}`);
  return new Date(value).toISOString();
}
function zone(value) {
  const name = value == null ? 'UTC' : text(value, 'timezone', 80);
  try { new Intl.DateTimeFormat('en-US', { timeZone: name, calendar: 'gregory' }).format(0); } catch { throw new TypeError('invalid timezone'); }
  return name;
}
function parts(at, timezone) {
  const got = new Intl.DateTimeFormat('en-CA', { timeZone: timezone, calendar: 'gregory', numberingSystem: 'latn', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' }).formatToParts(new Date(at));
  const out = Object.fromEntries(got.filter((p) => p.type !== 'literal').map((p) => [p.type, Number(p.value)]));
  return out;
}
function localLabel(p) { return `${String(p.year).padStart(4, '0')}-${String(p.month).padStart(2, '0')}-${String(p.day).padStart(2, '0')}`; }
function localMidnight(year, month, day, timezone) {
  // Convert a civil midnight through the timezone's actual offset. Iteration
  // handles DST changes without assuming that a local day lasts 24 hours.
  const desired = Date.UTC(year, month - 1, day, 0, 0, 0);
  let candidate = desired;
  for (let i = 0; i < 4; i++) {
    const p = parts(new Date(candidate).toISOString(), timezone);
    const represented = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
    candidate = desired - (represented - candidate);
  }
  const check = parts(new Date(candidate).toISOString(), timezone);
  if (check.year !== year || check.month !== month || check.day !== day || check.hour !== 0 || check.minute !== 0) throw new RangeError('nonexistent local calendar boundary');
  return new Date(candidate).toISOString();
}
function nextDay(p) { const d = new Date(Date.UTC(p.year, p.month - 1, p.day + 1)); return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate() }; }
function validDate(date) {
  if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return false;
  const [year, month, day] = date.split('-').map(Number); const parsed = new Date(Date.UTC(year, month - 1, day));
  return parsed.getUTCFullYear() === year && parsed.getUTCMonth() === month - 1 && parsed.getUTCDate() === day;
}
function nextIsoDate(date) { const [year, month, day] = date.split('-').map(Number); const p = nextDay({ year, month, day }); return localLabel(p); }
function dateWeekday(date) { return new Date(`${date}T00:00:00.000Z`).getUTCDay(); }

function normalizeBudgetTarget(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new TypeError('target must be an object');
  for (const key of Object.keys(input)) if (CONTROL.test(key)) throw new RangeError(`budget controls are not supported: ${key}`);
  const scope_kind = input.scope_kind;
  if (!SCOPES.has(scope_kind)) throw new TypeError('invalid scope_kind');
  const period_rule = input.period_rule;
  if (!PERIODS.has(period_rule)) throw new TypeError('invalid period_rule');
  const price_view = input.price_view == null ? 'original_estimate' : input.price_view;
  // Preserve the v1 target default. New callers must name the selected
  // evidence basis explicitly rather than silently reinterpreting old targets.
  const cost_basis = input.cost_basis == null ? 'model_estimate' : input.cost_basis;
  if (!VIEWS.has(price_view) || !BASES.has(cost_basis)) throw new TypeError('invalid price view or cost basis');
  if (price_view === 'provider_reported' && (scope_kind === 'prompt_tree' || scope_kind === 'session')) throw new RangeError('provider_reported is not attributable to this scope');
  const out = {
    budget_id: text(input.budget_id, 'budget_id'), version: input.version == null ? 1 : input.version,
    name: text(input.name, 'name', 120), target_amount: money(input.target_amount, 'target_amount'),
    currency: (() => { const x = text(input.currency, 'currency', 3); if (!/^[A-Z]{3}$/.test(x)) throw new TypeError('invalid currency'); return x; })(),
    scope_kind, scope_identity: text(input.scope_identity, 'scope_identity'), period_rule, timezone: zone(input.timezone),
    price_view, cost_basis,
  };
  if (!Number.isSafeInteger(out.version) || out.version <= 0) throw new TypeError('invalid version');
  if (scope_kind === 'prompt_tree') { out.session_id = text(input.session_id, 'session_id'); }
  else if (input.session_id != null) out.session_id = text(input.session_id, 'session_id');
  if (scope_kind === 'project') {
    if (!Array.isArray(input.session_ids) || input.session_ids.length > 100) throw new TypeError('project requires session_ids');
    out.session_ids = [...new Set(input.session_ids.map((x) => text(x, 'session_id')))];
    if (out.session_ids.length !== input.session_ids.length) throw new TypeError('project session_ids must be unique');
    Object.freeze(out.session_ids);
  }
  if (period_rule === 'fixed_interval') {
    out.from = instant(input.from, 'from'); out.to = instant(input.to, 'to');
    if (Date.parse(out.to) <= Date.parse(out.from)) throw new RangeError('to must be after from');
  }
  if (input.effective_from != null) out.effective_from = instant(input.effective_from, 'effective_from');
  return Object.freeze(out);
}

function resolveBudgetPeriod(target, { now } = {}) {
  target = normalizeBudgetTarget(target); const at = instant(now, 'now');
  if (target.period_rule === 'lifetime') return { rule: 'lifetime', from: null, to: null, timezone: target.timezone, local_label: null };
  if (target.period_rule === 'fixed_interval') return { rule: 'fixed_interval', from: target.from, to: target.to, timezone: target.timezone, local_label: null };
  const p = parts(at, target.timezone);
  if (target.period_rule === 'calendar_day') {
    const q = nextDay(p);
    return { rule: 'calendar_day', from: localMidnight(p.year, p.month, p.day, target.timezone), to: localMidnight(q.year, q.month, q.day, target.timezone), timezone: target.timezone, local_label: localLabel(p) };
  }
  const q = p.month === 12 ? { year: p.year + 1, month: 1 } : { year: p.year, month: p.month + 1 };
  return { rule: 'month', from: localMidnight(p.year, p.month, 1, target.timezone), to: localMidnight(q.year, q.month, 1, target.timezone), timezone: target.timezone, local_label: `${String(p.year).padStart(4, '0')}-${String(p.month).padStart(2, '0')}` };
}

function matches(target, row) {
  if (target.scope_kind === 'prompt_tree') return row.session_id === target.session_id && row.origin_prompt_id === target.scope_identity;
  if (target.scope_kind === 'session') return row.session_id === target.scope_identity;
  if (target.scope_kind === 'project') return target.session_ids.includes(row.session_id);
  if (target.scope_kind === 'model') return row.served_model === target.scope_identity;
  return row.accounting_metadata?.route_id === target.scope_identity || row.route === target.scope_identity;
}
function inPeriod(row, period) {
  if (!period.from) return true;
  const stamp = row.occurred_at;
  return typeof stamp === 'string' && Date.parse(stamp) >= Date.parse(period.from) && Date.parse(stamp) < Date.parse(period.to);
}
function price(row, target) {
  const p = row.price_estimate;
  if (p && typeof p === 'object') {
    const actualBasis = p.billing_basis || p.cost_basis;
    const viewCompatible = target.price_view === 'latest_recorded' ? ['original_estimate', 'explicit_reprice'].includes(p.view) : p.view === target.price_view;
    if (p.currency !== target.currency || !viewCompatible) return { amount: null, complete: false, reason: 'incompatible_price' };
    if (target.cost_basis === 'model_estimate' && actualBasis !== 'model_estimate') return { amount: null, complete: false, reason: 'ambiguous_model_estimate_basis' };
    if (actualBasis !== target.cost_basis) return { amount: null, complete: false, reason: 'incompatible_price' };
    const allowCredit = target.price_view === 'provider_reported' && target.cost_basis === 'provider_reported' && p.billing_evidence === true;
    try { return { amount: money(p.known_estimate_decimal, 'price', !allowCredit), complete: p.complete === true, reason: p.complete === true ? null : 'partial_price' }; } catch { return { amount: null, complete: false, reason: 'invalid_price' }; }
  }
  if (row.cost_decimal != null) {
    if (row.currency !== target.currency || row.price_view !== target.price_view || (row.billing_basis || row.cost_basis) !== target.cost_basis) return { amount: null, complete: false, reason: 'incompatible_price' };
    const allowCredit = target.price_view === 'provider_reported' && target.cost_basis === 'provider_reported' && row.billing_evidence === true;
    try { return { amount: money(row.cost_decimal, 'cost_decimal', !allowCredit), complete: true, reason: null }; } catch { return { amount: null, complete: false, reason: 'invalid_price' }; }
  }
  if (row.cost_usd != null) return { amount: null, complete: false, legacy: true, reason: 'legacy_real_unavailable_exact' };
  return { amount: null, complete: false, reason: 'missing_price' };
}
function computeBudgetReport(target, { attempts = [], coverage = {}, settlement = {}, now, dailyHistory = [] } = {}) {
  target = normalizeBudgetTarget(target); const period = resolveBudgetPeriod(target, { now });
  if (!Array.isArray(attempts)) throw new TypeError('attempts must be an array');
  const viable = attempts.filter((x) => x && typeof x === 'object' && x.owner != null && x.attempt_id != null);
  const reduced = reduceUsageObservations(viable.map((row) => ({ ...row, observation_type: 'attempt' })));
  // The accounting reducer intentionally strips pricing and accounting
  // extensions. Recover them only from the exact observation it selected:
  // owner + source record (or observation id) + revision.  In particular, do
  // not borrow metadata from an earlier revision with equal token counts.
  const raw = new Map(); const conflictingExtensions = new Set();
  for (const row of viable) {
    const revision = Number.isFinite(row.revision) ? row.revision : 0;
    for (const key of [row.source_record_id == null ? null : `${row.owner}\0source\0${row.source_record_id}\0${revision}`, row.id == null ? null : `${row.owner}\0id\0${row.id}\0${revision}`]) if (key) {
      const previous = raw.get(key);
      const extension = JSON.stringify({ price_estimate: row.price_estimate, cost_decimal: row.cost_decimal, currency: row.currency, price_view: row.price_view, cost_basis: row.cost_basis, accounting_metadata: row.accounting_metadata });
      if (previous && JSON.stringify({ price_estimate: previous.price_estimate, cost_decimal: previous.cost_decimal, currency: previous.currency, price_view: previous.price_view, cost_basis: previous.cost_basis, accounting_metadata: previous.accounting_metadata }) !== extension) conflictingExtensions.add(key);
      else raw.set(key, row);
    }
  }
  const extensionFor = (row) => {
    const sourceKey = `${row.owner}\0source\0${row.source_record_id}\0${row.revision}`; const idKey = `${row.owner}\0id\0${row.id}\0${row.revision}`;
    if (conflictingExtensions.has(sourceKey) || conflictingExtensions.has(idKey)) return { ...row, extension_conflict: true };
    return raw.get(sourceKey) || raw.get(idKey) || row;
  };
  const selected = reduced.attempts.map(extensionFor).filter((row) => matches(target, row) && inPeriod(row, period));
  let known = '0'; let observedUnallocated = '0'; let unpriced = 0; let partial = 0; let legacy = 0; const diagnostics = [...reduced.diagnostics]; let unknownOccurrence = 0;
  for (const row of selected) {
    const observedFallback = row.accounting_metadata?.clock_basis === 'observed_fallback';
    const item = price(row, target);
    if (row.extension_conflict) { unpriced++; partial++; diagnostics.push({ code: 'conflicting_selected_extension', attempt_id: row.attempt_id }); continue; }
    if (observedFallback && target.period_rule !== 'lifetime') {
      unknownOccurrence++; if (item.amount !== null) observedUnallocated = decimalAdd(observedUnallocated, item.amount); else unpriced++;
      diagnostics.push({ code: 'observed_unallocated_occurrence', attempt_id: row.attempt_id }); continue;
    }
    if (item.amount !== null) known = decimalAdd(known, item.amount); else unpriced++;
    if (!item.complete) partial++;
    if (item.legacy) legacy++;
    if (item.reason) diagnostics.push({ code: item.reason, attempt_id: row.attempt_id });
  }
  const pending = Array.isArray(settlement.pending_descendants) ? settlement.pending_descendants.length : Number(settlement.pending_descendants ?? 0);
  const active = Math.max(Number(coverage.active_descendants ?? reduced.coverage.active_descendants ?? 0), pending, settlement.active === true ? 1 : 0, settlement.awaiting_reconciliation === true ? 1 : 0);
  const suppliedCoverage = coverage.complete !== false && settlement.incomplete !== true && settlement.settled !== false;
  const pricing_complete = selected.length > 0 && unpriced === 0 && partial === 0;
  // A caller may provide independently reconciled coverage.  In its absence,
  // retain the reducer's conservative lifecycle assessment.
  const explicitlyReconciled = settlement.settled === true && settlement.incomplete === false && settlement.active !== true && settlement.awaiting_reconciliation !== true && pending === 0;
  const coverage_complete = selected.length > 0 && suppliedCoverage && active === 0 && unknownOccurrence === 0 &&
    (explicitlyReconciled || (coverage.complete !== true && reduced.settlement.incomplete === false));
  const report = { schema_version: 1, budget_id: target.budget_id, target_version: target.version, currency: target.currency, price_view: target.price_view, period,
    known_spend: known, remaining_on_known_spend: decimalSubtract(target.target_amount, known), variance_on_known_spend: decimalSubtract(known, target.target_amount),
    utilization_on_known_spend: target.target_amount === '0' ? null : decimalDivide(known, target.target_amount), pricing_complete, coverage_complete,
    unpriced_attempts: unpriced, partially_unpriced_calls: partial, active_descendants: active,
    diagnostics, legacy_price_provenance: legacy, observed_unallocated_spend: observedUnallocated, observed_unallocated_count: unknownOccurrence, excluded_unknown_occurrence: unknownOccurrence, execution_effect: 'none' };
  const forecast = forecastBudgetPeriod({ period, knownSpend: known, currency: target.currency, dailyHistory, now, pricingComplete: pricing_complete, coverageComplete: coverage_complete, costBasis: target.cost_basis });
  report.forecast = forecast.forecast; report.forecast_reason = forecast.reason;
  return report;
}
function forecastBudgetPeriod({ period, knownSpend = '0', currency, dailyHistory = [], now, pricingComplete, coverageComplete, costBasis } = {}) {
  if (!period || !period.from || !period.to) return { forecast: null, reason: 'unbounded_period' };
  if (!pricingComplete || !coverageComplete) return { forecast: null, reason: 'incomplete_evidence' };
  const at = Date.parse(instant(now, 'now')); const start = Date.parse(period.from); const end = Date.parse(period.to);
  if (!(at > start && end > at)) return { forecast: null, reason: 'no_elapsed_period' };
  if (!Array.isArray(dailyHistory) || dailyHistory.length > 366) throw new TypeError('invalid dailyHistory');
  const asOfDate = localLabel(parts(new Date(at).toISOString(), period.timezone || 'UTC'));
  const dates = new Set(); const complete = [];
  for (const row of dailyHistory) {
    if (!row || typeof row !== 'object' || !validDate(row.date) || dates.has(row.date) || row.date >= asOfDate) throw new TypeError('invalid, future, or duplicate daily history');
    dates.add(row.date); if (row.currency !== currency || row.complete !== true || !['occurred', 'consumption'].includes(row.clock_basis) || row.cost_basis !== costBasis) continue;
    complete.push({ ...row, amount_decimal: money(row.amount_decimal) });
  }
  if (complete.length < 7) return { forecast: null, reason: 'insufficient_complete_daily_history' };
  const elapsedMillis = at - start; const totalMillis = end - start;
  if (elapsedMillis <= 0) return { forecast: null, reason: 'no_elapsed_period' };
  const burn = decimalDivide(money(knownSpend), String(elapsedMillis));
  const projected = decimalMultiply(burn, String(totalMillis));
  const forecast = { method: 'simple_linear', projected_spend: projected, burn_rate_per_millisecond: burn, window: { from: period.from, as_of: new Date(at).toISOString(), to: period.to }, coverage: { complete_daily_records: complete.length, pricing_complete: true, coverage_complete: true, cost_basis: costBasis } };
  const byWeekday = new Map();
  for (const row of complete) { const day = new Date(`${row.date}T00:00:00Z`).getUTCDay(); (byWeekday.get(day) || (byWeekday.set(day, []), byWeekday.get(day))).push(row.amount_decimal); }
  if (complete.length >= 14 && [...Array(7).keys()].every((d) => (byWeekday.get(d) || []).length >= 2)) {
    const rate = (values, kind) => { const ordered = [...values].sort(compareMoney); if (kind === 'low') return ordered[0]; if (kind === 'high') return ordered.at(-1); return ordered[Math.floor(ordered.length / 2)]; };
    const future = []; for (let d = asOfDate; d < localLabel(parts(period.to, period.timezone || 'UTC')); d = nextIsoDate(d)) future.push(d);
    const projections = {};
    for (const kind of ['low', 'median', 'high']) {
      const weekday_rates = Object.fromEntries([...Array(7).keys()].map((day) => [day, rate(byWeekday.get(day), kind)]));
      projections[kind] = { label: `${kind} observed weekday scenario`, projected_remaining_spend: sumMoney(future.map((d) => weekday_rates[dateWeekday(d)])), weekday_rates, provenance: { method: 'per_weekday_observed_order_statistic', complete_samples_per_weekday: 2 } };
    }
    return { forecast: { method: 'simple_linear_baseline_with_empirical_weekday_scenarios', baseline: forecast, scenarios: projections }, reason: null };
  }
  return { forecast, reason: null };
}

module.exports = { normalizeBudgetTarget, resolveBudgetPeriod, computeBudgetReport, forecastBudgetPeriod };

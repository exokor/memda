'use strict';

// Display-only task spend helpers (moved out of worker-ledger.js so worker-observability.js can
// read a worker's spend without a worker-ledger <-> worker-observability require cycle.
// Never a comparison target anywhere (source pin
// spend-never-enforced).

// Display-only spend from the budget snapshot's spend/pricingBasis.
// pricing_basis is the basis of the last priced request, or 'unpriced' when none
// were priced. Never a comparison target anywhere (source pin spend-never-enforced).
function _spendFields(requestBudget) {
  const spend = requestBudget && typeof requestBudget === 'object' ? requestBudget.spend : null;
  if (!spend || typeof spend !== 'object') return null;
  return {
    usd: typeof spend.usd === 'number' ? spend.usd : null,
    priced_requests: Number.isSafeInteger(spend.pricedRequests) ? spend.pricedRequests : 0,
    unpriced_requests: Number.isSafeInteger(spend.unpricedRequests) ? spend.unpricedRequests : 0,
    pricing_basis: typeof requestBudget.pricingBasis === 'string' && requestBudget.pricingBasis ? requestBudget.pricingBasis : 'unpriced',
  };
}

// Task-scoped spend. Proxied: the resume's carry-in spend plus this
// generation's snapshot spend (usd sums the non-null parts; null when both are null).
// Proxyless (native lane): the CLI-reported result.total_cost_usd per generation, summed.
// Display-only -- no stop is ever derived from it (source pin spend-never-enforced).
// The CLI's own total_cost_usd, summed over generations -- a SEPARATE figure
// from the journal-priced spend.usd, never added to it. Rows stored before the rename carry
// `costUsd`; read both. Display-only (spend-never-enforced).
function _cliReportedCostUsd(runtime) {
  const parts = [];
  for (const g of Array.isArray(runtime?.generations) ? runtime.generations : []) {
    const v = g?.cliReportedCostUsd ?? g?.costUsd;
    if (Number.isFinite(v)) parts.push(v);
  }
  const cur = runtime?.cliReportedCostUsd ?? runtime?.costUsd;
  if (Number.isFinite(cur)) parts.push(cur);
  return parts.length ? parts.reduce((a, b) => a + b, 0) : null;
}

function _taskSpend(runtime, proxied) {
  if (!proxied) {
    const usd = _cliReportedCostUsd(runtime);
    return usd === null ? null : { usd, priced_requests: 0, unpriced_requests: 0, pricing_basis: 'cli_reported' };
  }
  const carry = runtime?.taskCarry;
  const carryUsd = carry && typeof carry.spendUsd === 'number' ? carry.spendUsd : null;
  const carryPriced = carry && Number.isSafeInteger(carry.pricedRequests) ? carry.pricedRequests : 0;
  const carryUnpriced = carry && Number.isSafeInteger(carry.unpricedRequests) ? carry.unpricedRequests : 0;
  const current = _spendFields(runtime?.requestBudget);
  const bothNull = carryUsd === null && (current === null || current.usd === null);
  return {
    usd: bothNull ? null : (carryUsd || 0) + ((current && current.usd) || 0),
    priced_requests: carryPriced + (current ? current.priced_requests : 0),
    unpriced_requests: carryUnpriced + (current ? current.unpriced_requests : 0),
    pricing_basis: current ? current.pricing_basis : 'unpriced',
  };
}

module.exports = { spendFields: _spendFields, cliReportedCostUsd: _cliReportedCostUsd, taskSpend: _taskSpend };

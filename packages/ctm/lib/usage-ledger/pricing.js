'use strict';

// Per-call pricing for the usage ledger.
//
// There is NO pricing formula here. Every cost comes from the established pricer
// lib/usage-tariff.js (createCtmTariffResolver + priceAttempt), which is exactly what the
// current usage page uses: the fetched Memda rows, the checked-in seed fallback, distinct
// 5m/1h cache-write rates, and exact decimals.
//
// The pricer lives inside the usage-ledger writer worker, which opens NO other database and
// makes NO HTTP calls: main posts the projected rate rows once per hint, and this module
// turns them into a resolver. Everything else is pure.
//
// Rows are identity-keyed by their content hash, so the same rows always produce the same
// `price_version` and a row whose version differs is exactly a row priced by other rows.

const crypto = require('node:crypto');

const { createCtmTariffResolver, priceAttempt, projectPricingRows } = require('../usage-tariff');
const { fallbackPricingRows } = require('@memda/shared/model-pricing');
const { normalizeTokenUsage } = require('@memda/shared/usage-contract');
const { canonicalRate, decimalDivide } = require('@memda/shared/usage-pricing');

// The tariff snapshot id hashes the moment the RATE ROWS were captured; the ledger stores no
// snapshot id, so a constant keeps the price a pure function of (rows, call). It is also what
// makes the reprice pass a pure comparison: same rows in, same version and same price out.
const PRICING_CAPTURED_AT = '2026-10-12T00:00:00.000Z';
// p1 -> p2: the version identifies an ALGORITHM REVISION, so a change to how
// a call is turned into canonical usage (the recorded zero cache-write count) or into rates
// (conditional context tiers) must move it. store.js's repriceBatch skips rows already at the
// current version, which is what makes the historical p1 rows with a NULL cost eligible for one
// bounded repair pass over the SAME catalog — without the bump they could never be revisited.
const VERSION_PREFIX = 'p2:';
const VERSION_DIGEST_CHARS = 16;

// Copied verbatim from the retired legacy Claude transcript adapter's `providerFromModel`:
// on an Anthropic-shaped face the served model name carries the real
// vendor, and the tariff rows are matched per vendor.
function providerFromModel(model) {
  const name = String(model || '');
  if (/^claude-/i.test(name)) return 'anthropic';
  if (/^glm-/i.test(name)) return 'zhipu';
  if (/^(gpt|o\d)-/i.test(name)) return 'openai';
  if (/^gemini-/i.test(name)) return 'google';
  if (/^deepseek-/i.test(name)) return 'deepseek';
  if (/^kimi-/i.test(name)) return 'moonshot';
  return 'anthropic';
}

// The usage-ledger provider token for a call row: Codex rollouts are OpenAI-cased; a Claude
// transcript is priced under the vendor its model name names.
function ledgerProvider(call) {
  const provider = call && call.provider;
  if (provider === 'codex') return 'openai';
  return providerFromModel(call && call.model);
}

// The call row, rebuilt into the provider's raw usage shape exactly as the OLD adapters fed
// it (the retired Claude transcript adapter's anthropic face; the retired Codex rollout adapter's openai face),
// then normalized by the canonical normalizer. Reusing the adapters' construction is the
// whole point: a ledger cost must equal the cost the current page computes for the same call.
//
// Every count is passed to the normalizer AS RECORDED. The ledger's own
// columns are NOT NULL integers (`0` = "the provider reported zero"), so a stored 0 is evidence and
// must survive as `0` — that is the whole point of the Codex fix. But `Number(raw) || 0` silently
// turned an ABSENT, null, empty, NaN, Infinity, fractional or negative value into a RECORDED ZERO,
// which let a call whose write count was never actually recorded price as if the count were known.
// An unrecorded count is now handed over as `null` ("present, not reported"), which the canonical
// normalizer already treats as unknown — the openai face then has no ordinary-input decomposition
// and the call is left unpriced instead of being over- or under-charged. The global normalizer's
// own semantics are untouched; only this reconstruction stops manufacturing values.
//
// The acceptance rule is EXACTLY packages/shared/usage-contract.js's `tokenCount`: an actual JS number that
// is a non-negative safe integer. Nothing is coerced, so a boolean, an array, an object, a numeric
// string or whitespace is "not recorded" rather than a plausible-looking count — `Number('0')`,
// `Number(true)`, `Number([])` and `Number([0])` are all 0, which is precisely the manufacturing
// this rejects. The literal numeric `0` stays a recorded zero.
function recordedCount(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

// Sum of recorded counts, or null when ANY operand is unrecorded. `null + n` is `n` in JS, which
// is exactly the silent-zero failure this avoids: a partially reported total is not a total.
function sumRecorded(...values) {
  let total = 0;
  for (const value of values) {
    if (value === null) return null;
    total += value;
  }
  return total;
}

function ledgerUsage(call) {
  const row = call || {};
  const input = recordedCount(row.input);
  const output = recordedCount(row.output);
  const cacheRead = recordedCount(row.cache_read);
  const cacheWrite5m = recordedCount(row.cache_write_5m);
  const cacheWrite1h = recordedCount(row.cache_write_1h);
  const reasoning = recordedCount(row.reasoning);

  if (row.provider === 'codex') {
    return normalizeTokenUsage({
      input_tokens: sumRecorded(input, cacheRead),
      output_tokens: output,
      input_tokens_details: {
        cached_tokens: cacheRead,
        // The ledger row's counts are RECORDED numeric values, so a recorded 0 is evidence and
        // must be passed through: it is what tells the canonical normalizer the cache-write
        // bucket is known-zero (so ordinary input is knowable) rather than unknown (which leaves
        // the call unpriced as missing_components:ordinary_input+cache_write_unspecified).
        // Omitting the key for a recorded 0 was the p1 bug; manufacturing a 0 for an unrecorded
        // count would be the same bug in the other direction.
        cache_write_tokens: cacheWrite5m,
      },
      output_tokens_details: { reasoning_tokens: reasoning },
    }, { shape: 'openai', provider: 'openai' });
  }

  return normalizeTokenUsage({
    input_tokens: input,
    cache_read_input_tokens: cacheRead,
    cache_creation_input_tokens: sumRecorded(cacheWrite5m, cacheWrite1h),
    cache_creation: {
      ephemeral_5m_input_tokens: cacheWrite5m,
      ephemeral_1h_input_tokens: cacheWrite1h,
    },
    output_tokens: output,
  }, { shape: 'anthropic', provider: 'anthropic' });
}

// Ship the narrowed projection of the cached catalog (memoised per cache load); if even that is over the payload
// guard, keep the two providers this ingester prices (anthropic, openai). Moved here from the retired
// legacy ingest boot module so the KEEP usage-ledger client can keep its pricingRows input.
const MAX_PRICING_ROWS_BYTES = 1536 * 1024;
function pricingRowsGuard(getRows) {
  const projected = new WeakMap();
  return () => {
    const rows = typeof getRows === 'function' ? getRows() : null;
    if (!Array.isArray(rows) || !rows.length) return null;
    if (!projected.has(rows)) {
      let narrowed = projectPricingRows(rows);
      if (Buffer.byteLength(JSON.stringify(narrowed)) > MAX_PRICING_ROWS_BYTES) {
        narrowed = narrowed.filter((row) => ['anthropic', 'openai'].includes(String(row.provider || row.provider_type || '').toLowerCase()));
      }
      projected.set(rows, narrowed.length && Buffer.byteLength(JSON.stringify(narrowed)) <= MAX_PRICING_ROWS_BYTES ? narrowed : null);
    }
    return projected.get(rows);
  };
}

// The installed live rows are only half of what a price depends on: the resolver's other half is
// the checked-in seed. Hashing both (plus the algorithm revision in VERSION_PREFIX) is what makes
// `price_version` a deterministic function of every input that can change a price, so a
// regenerated seed re-arms one bounded repricing pass instead of silently keeping stale costs.
function versionOf(rows) {
  const payload = JSON.stringify([VERSION_PREFIX, fallbackPricingRows(), Array.isArray(rows) ? rows : []]);
  return `${VERSION_PREFIX}${crypto.createHash('sha256').update(payload).digest('hex').slice(0, VERSION_DIGEST_CHARS)}`;
}

// A resolver over the seed alone. The shared resolver's seed fallback needs no fetch at all —
// that is what makes the seed usable BEFORE any catalog message — and building one performs no
// I/O: the ledger worker makes no HTTP calls and opens no other database.
function seedResolver() {
  return createCtmTariffResolver({ clock: () => PRICING_CAPTURED_AT, fetchPricingRows: async () => [] });
}

// Exact micro-dollar conversion. The tariff's total is a canonical
// decimal STRING; the ledger stores integer micro-dollars. `Math.round(Number(total) * 1e6)` is not
// that conversion: the multiplication is inexact, so a total that is exactly half a micro can be
// pushed below the tie and rounded DOWN, and a float that happens to be near an integer can be
// rounded to a value the decimal never had. Dividing the exact decimal by one micro at scale 0 is
// the repo's established half-up rounding (packages/shared/usage-pricing.js decimalDivide), and it yields an
// integer string, so the only conversion to Number happens after rounding.
//
// Anything that is not a canonical non-negative decimal, or whose exact micro total does not fit a
// safe integer, is `null` (unpriced) — never a rounded approximation of an unknown number.
const MICRO_DOLLAR = '0.000001';
function microsFromCostDecimal(knownCostDecimal) {
  if (knownCostDecimal == null) return null;
  // Non-negativity is checked FIRST, with the repo's canonical-rate validator: it throws for a
  // negative or non-decimal value and returns null for null/''/boolean. This ordering is load
  // bearing — the exact-decimal division below truncates toward zero, so '-0.0000001' would render
  // as '0' and a negative total would silently become free. The canonical form is used for
  // VALIDATION ONLY: the exact input string is what gets divided, so a total with more than the
  // canonical 12 decimal places is never rounded twice.
  try {
    if (canonicalRate(knownCostDecimal) === null) return null;
  } catch (err) {
    return null; // expected: a negative or non-decimal total is not a price
  }
  let microsText;
  try {
    microsText = decimalDivide(String(knownCostDecimal), MICRO_DOLLAR, { scale: 0 });
  } catch (err) {
    return null; // expected: a non-canonical total is not a price
  }
  const micros = Number(microsText);
  return Number.isSafeInteger(micros) && micros >= 0 ? micros : null;
}

// A resolver over exactly `rows`, built and refreshed (no I/O beyond the in-memory row set)
// before the caller swaps it in, so no LIVE tick ever observes a half-built pricer.
async function buildResolver(rows) {
  const resolver = createCtmTariffResolver({ clock: () => PRICING_CAPTURED_AT, fetchPricingRows: async () => rows });
  await resolver.refresh();
  return resolver;
}

/**
 * The ledger pricer: one resolver built from the pricing rows main posts (falling back to the
 * checked-in seed), plus the version that identifies both the rows and the pricing algorithm.
 */
function createLedgerPricer() {
  // Seed-capable from construction: the checked-in seed (packages/shared/model-pricing.js) is a synchronous
  // floor, so a worker that has not yet been handed the live catalog still prices every
  // seed-known model instead of storing NULL for calls it could already estimate — and it carries a
  // real version, so those seed prices are themselves a state the bounded reprice pass can settle.
  // The live rows replace it as soon as main posts them.
  let resolver = null;
  let version = versionOf([]);
  try {
    resolver = seedResolver();
  } catch (err) {
    // expected: an unbuildable seed leaves calls at cost_micros null — never a fabricated price
    resolver = null;
  }

  /**
   * Swap in a new resolver for `rows`. `null`/empty rows keep the current state (main only
   * posts non-empty rows; "cost accounting off" means rows are never posted at all).
   *
   * @param {Array<object>|null} rows
   * @returns {Promise<{version: string|null, changed: boolean}>}
   */
  async function setRows(rows) {
    if (!Array.isArray(rows) || rows.length === 0) return { version, changed: false };
    const nextVersion = versionOf(rows);
    if (nextVersion === version) return { version, changed: false };
    let next = null;
    try {
      next = await buildResolver(rows);
    } catch (err) {
      // expected: a row set the resolver cannot load leaves the current prices in place
      return { version, changed: false };
    }
    // Only swap AFTER refresh resolves: a LIVE tick that runs during the await keeps using
    // the previous resolver, never a half-built one.
    resolver = next;
    version = nextVersion;
    return { version, changed: true };
  }

  /**
   * Price one call row. Never throws: an unpriceable call is `cost_micros: null` at the
   * current version (which counts as unpriced and is retried by the next pass).
   *
   * @param {object} call
   * @returns {{cost_micros: number|null, price_version: string|null}}
   */
  function price(call) {
    // No resolver at all (the seed itself failed to build): the call is stored unpriced and
    // versioned as null, and a later reprice pass prices it.
    if (!resolver || !version) return { cost_micros: null, price_version: null };
    const row = call || {};
    const ts = Number(row.ts);
    const model = typeof row.model === 'string' ? row.model.trim() : '';
    if (!Number.isFinite(ts) || ts <= 0 || !model) return { cost_micros: null, price_version: version };
    try {
      const priced = priceAttempt(resolver, {
        provider: ledgerProvider(row),
        served_model: row.model,
        usage: ledgerUsage(row),
        occurred_at: new Date(ts).toISOString(),
      });
      const micros = priced.pricing_complete ? microsFromCostDecimal(priced.known_cost_decimal) : null;
      return { cost_micros: micros, price_version: version };
    } catch (err) {
      return { cost_micros: null, price_version: version }; // expected: unpriceable usage stays unpriced
    }
  }

  return { setRows, price, version: () => version };
}

module.exports = {
  createLedgerPricer,
  ledgerProvider,
  ledgerUsage,
  // Exported so the exact micro conversion can be pinned against hand-written decimals that a
  // real rate/token combination cannot reach (a canonical decimal may carry 12 rate decimals).
  microsFromCostDecimal,
  MICRO_DOLLAR,
  PRICING_CAPTURED_AT,
  pricingRowsGuard,
  MAX_PRICING_ROWS_BYTES,
};

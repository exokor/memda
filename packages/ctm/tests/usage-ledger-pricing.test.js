'use strict';

// Usage-ledger pricing tests.
//
// The ledger prices every call with the ESTABLISHED pricer (lib/usage-tariff.js), so these
// tests cross-check the ledger cost against `priceAttempt` over the same rows rather than
// re-deriving an arithmetic. The one hand-computed case pins the 1h cache-write rule
// (2x the base input rate) so a silent rate regression cannot hide behind a shared helper.
//
// This file adds three independent statements on top of that cross-check, none of which can pass
// by agreeing with the module:
//   - a hand-computed Codex call with a RECORDED ZERO cache-write count, whose full price is
//     written out as arithmetic in the test body;
//   - the conditional-context boundary (price the 272000th inclusive input token at the base
//     rate, the 272001st at the published long-context rate);
//   - a historical `p1:` row with a NULL cost, repaired by one reprice pass at the current
//     version over the SAME rows (which is the only thing a version bump buys).
//
// Temp dirs only (hygiene rule H-7); every store is closed and every temp dir removed.

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { openUsageLedger } = require('../lib/usage-ledger/store');
const { createUsageIngestor } = require('../lib/usage-ledger/ingest');
const { createLedgerPricer, ledgerProvider, ledgerUsage, microsFromCostDecimal } = require('../lib/usage-ledger/pricing');
const { createCtmTariffResolver, priceAttempt, projectPricingRows } = require('../lib/usage-tariff');
const { normalizeTokenUsage } = require('@memda/shared/usage-contract');
const { fallbackPricingRows, boundedPricingTiers, MAX_PRICING_TIERS } = require('@memda/shared/model-pricing');

// The seed ids this file prices with: one Claude Opus, one Claude Sonnet, one OpenAI GPT.
const OPUS = 'claude-opus-4-6';
const SONNET = 'claude-sonnet-4-5';
const GPT = 'gpt-5.6-terra';
// Not in the checked-in seed at p1; these tests install it as an explicit
// row so the tier arithmetic is independent of whether the seed has been regenerated yet.
const SOL = 'gpt-6.1-sol';
const SOL_ROWS = [{
  id: SOL,
  provider: 'openai',
  cost_per_1m_input: 2, cost_per_1m_output: 10,
  cost_per_1m_cache_read: 0.1, cost_per_1m_cache_write: 2.5,
  // Official published long-context regime (developers.openai.com): above 272000
  // inclusive input, $4 in / $0.2 cache read / $5 cache write / $15 out per 1M.
  pricing_tiers: [{
    input_tokens_gt: 272000,
    cost_per_1m_input: '4', cost_per_1m_output: '15',
    cost_per_1m_cache_read: '0.2', cost_per_1m_cache_write: '5',
  }],
}];
const UNKNOWN = 'no-such-model-xyz';
const OCCURRED_AT = '2026-10-12T00:00:01.000Z';
const TS = Date.parse(OCCURRED_AT);

const TMP_DIRS = [];
const STORES = [];

function makeDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  TMP_DIRS.push(dir);
  return dir;
}

function open(dbPath) {
  const store = openUsageLedger(dbPath);
  STORES.push(store);
  return store;
}

after(() => {
  for (const store of STORES) {
    try {
      store.close();
    } catch {
      /* expected: a test may already have closed it */
    }
  }
  for (const dir of TMP_DIRS) fs.rmSync(dir, { recursive: true, force: true });
});

// A resolver over exactly the rows the pricer was given: the independent side of the
// comparison (the ledger resolver is built by lib/usage-ledger/pricing.js).
async function resolverOver(rows) {
  const resolver = createCtmTariffResolver({ clock: () => '2026-10-12T00:00:00.000Z', fetchPricingRows: async () => rows });
  await resolver.refresh();
  return resolver;
}

// The provider raw usage shape exactly as the OLD adapters fed normalizeTokenUsage
// (lib/usage-adapters/claude-transcript.js:261 anthropic, codex-rollout.js:281 openai).
// Spelled out here, not imported, so the comparison does not lean on the module under test.
//
// Kept VERBATIM as the p1 behaviour, because the difference between it and ledgerUsage() is
// exactly the regression under test: `...(cache_write_5m > 0 ? {...} : {})` dropped a recorded
// zero, so the canonical normalizer read the cache-write bucket as UNKNOWN and left the call
// unpriced (missing_components:ordinary_input+cache_write_unspecified).
function oldAdapterUsage(call) {
  if (call.provider === 'codex') {
    return normalizeTokenUsage({
      input_tokens: call.input + call.cache_read,
      output_tokens: call.output,
      input_tokens_details: {
        cached_tokens: call.cache_read,
        ...(call.cache_write_5m > 0 ? { cache_write_tokens: call.cache_write_5m } : {}),
      },
      output_tokens_details: { reasoning_tokens: call.reasoning },
    }, { shape: 'openai', provider: 'openai' });
  }
  return normalizeTokenUsage({
    input_tokens: call.input,
    cache_read_input_tokens: call.cache_read,
    cache_creation_input_tokens: call.cache_write_5m + call.cache_write_1h,
    cache_creation: {
      ephemeral_5m_input_tokens: call.cache_write_5m,
      ephemeral_1h_input_tokens: call.cache_write_1h,
    },
    output_tokens: call.output,
  }, { shape: 'anthropic', provider: 'anthropic' });
}

// A ledger call row with EVERY token field non-zero.
function ledgerCall(over = {}) {
  return {
    call_key: 'k1',
    provider: 'claude',
    session_id: 's1',
    agent_id: '',
    ts: TS,
    model: OPUS,
    input: 1000,
    output: 500,
    cache_read: 2000,
    cache_write_5m: 3000,
    cache_write_1h: 4000,
    reasoning: 0,
    ...over,
  };
}

async function pricedMicros(rows, call) {
  const resolver = await resolverOver(rows);
  const priced = priceAttempt(resolver, {
    provider: ledgerProvider(call),
    served_model: call.model,
    usage: oldAdapterUsage(call),
    occurred_at: new Date(call.ts).toISOString(),
  });
  return priced.pricing_complete ? exactMicrosFromDecimal(priced.known_cost_decimal) : null;
}

// The exact micro-dollar conversion, written out here with BigInt so the cross-check does not lean
// on the module under test — and, specifically, not on `Math.round(Number(total) * 1e6)`, whose
// float multiply is exactly what the fix replaced. Half-up on the magnitude:
// micros = |N| * 10^6 / 10^scale, rounded up when twice the remainder reaches the divisor.
function exactMicrosFromDecimal(text) {
  const [whole, fraction = ''] = String(text).split('.');
  const digits = `${whole}${fraction}`;
  const numerator = BigInt(digits) * 1_000_000n;
  const denominator = 10n ** BigInt(fraction.length);
  let micros = numerator / denominator;
  if ((numerator % denominator) * 2n >= denominator) micros += 1n;
  return Number(micros);
}

// --- Every seed model prices identically over the same rows ----------------------------------

test('every seed model prices identically to priceAttempt over the same rows', async () => {
  const rows = fallbackPricingRows();
  const pricer = createLedgerPricer();
  const { changed } = await pricer.setRows(rows);
  assert.equal(changed, true, 'the first row set is a change');
  const version = pricer.version();
  // p1 -> p2: the prefix names the ALGORITHM REVISION, so historical rows priced by
  // the old algorithm are eligible for one bounded reprice pass without any catalog change.
  assert.ok(version.startsWith('p2:'), 'the version is namespaced by algorithm revision');
  assert.equal(version.length, 3 + 16, 'the version carries a 16-char digest');

  const cases = [
    { call: ledgerCall({ provider: 'claude', model: OPUS }), label: OPUS },
    { call: ledgerCall({ provider: 'claude', model: SONNET }), label: SONNET },
    // Codex: `input` already excludes the cached prefix, and a cache write is a SUBSET of
    // that non-cached input (codex-parse.js:37), so `input` must cover cache_write_5m.
    // Reasoning is a subset of output_tokens (codex-parse.js:38-42), so output covers it.
    { call: ledgerCall({ provider: 'codex', model: GPT, input: 3000, output: 900, cache_write_5m: 1000, cache_write_1h: 0, reasoning: 700 }), label: GPT },
  ];
  for (const { call, label } of cases) {
    const expected = await pricedMicros(rows, call);
    assert.ok(Number.isInteger(expected), label + ' resolves in the seed (got ' + expected + ')');
    const got = pricer.price(call);
    assert.equal(got.cost_micros, expected, label + ' micros');
    assert.equal(got.price_version, version);
  }

  // An unknown model is unpriced but still versioned (so it is not retried forever).
  const unknown = pricer.price(ledgerCall({ model: UNKNOWN }));
  assert.equal(unknown.cost_micros, null);
  assert.equal(unknown.price_version, version);
});

test('one hand-computed Claude call (1h writes at 2x the input rate)', async () => {
  // Explicit seed rates, so every number below can be checked by hand:
  //   input $3/M, output $15/M, cache_read $0.3/M, cache_write $3.75/M (5m),
  //   cache_write_1h = input * ANTHROPIC_1H_WRITE_INPUT_MULTIPLIER(2) = $6/M.
  const rows = [{
    id: SONNET, provider: 'anthropic',
    cost_per_1m_input: 3, cost_per_1m_output: 15,
    cost_per_1m_cache_read: 0.3, cost_per_1m_cache_write: 3.75,
  }];
  const pricer = createLedgerPricer();
  await pricer.setRows(rows);

  const call = ledgerCall({ model: SONNET, input: 1000, output: 500, cache_read: 2000, cache_write_5m: 3000, cache_write_1h: 4000 });
  // ordinary_input   1000 * 3    / 1e6 = 0.003
  // cached_input     2000 * 0.3  / 1e6 = 0.0006
  // cache_write_5m   3000 * 3.75 / 1e6 = 0.01125
  // cache_write_1h   4000 * 6    / 1e6 = 0.024
  // generated_output  500 * 15   / 1e6 = 0.0075
  // total                               = 0.04635  -> 46350 micros
  assert.equal(pricer.price(call).cost_micros, 46350);
});

test('version behaviour is content-addressed and empty rows keep the old state', async () => {
  const rowsA = fallbackPricingRows();
  const rowsB = rowsA.map((row) => (row.id === SONNET ? { ...row, cost_per_1m_input: 3.5 } : row));

  // A pricer is seed-capable from construction, so a call that arrives before
  // main posts the live catalog is priced from the seed (and VERSIONED, so it is a state the
  // bounded reprice pass can settle later) instead of stored unpriced.
  const bare = createLedgerPricer();
  const bareVersion = bare.version();
  assert.ok(bareVersion && bareVersion.startsWith('p2:'), `a bare pricer carries a seed version (${bareVersion})`);
  // Hand-computed against the checked-in seed's claude-opus-4-6 row (5 / 25 / 0.5 / 6.25, 1h
  // writes at 2x the input rate = 10):
  //   1000*5 + 2000*0.5 + 3000*6.25 + 4000*10 + 500*25 = 77250 per 1M  ->  77250 micros
  assert.equal(bare.price(ledgerCall()).cost_micros, 77250, 'seed-known models price before any rows');
  // An unknown model is still unpriced — but versioned, so the reprice pass does not retry it forever.
  assert.deepEqual(bare.price(ledgerCall({ model: UNKNOWN })), { cost_micros: null, price_version: bareVersion });

  const pricer = createLedgerPricer();
  assert.equal(pricer.version(), bareVersion, 'the seed version is deterministic');
  assert.equal((await pricer.setRows(rowsA)).changed, true);
  const versionA = pricer.version();
  assert.notEqual(versionA, bareVersion, 'installing live rows moves the version');

  // The same rows (a different array, same content) are not a change.
  assert.deepEqual(await pricer.setRows(fallbackPricingRows()), { version: versionA, changed: false });
  assert.equal(pricer.version(), versionA);

  // Different rows are a change, and move the version.
  assert.equal((await pricer.setRows(rowsB)).changed, true);
  const versionB = pricer.version();
  assert.notEqual(versionB, versionA);

  // null / [] keep the current rows and version.
  assert.deepEqual(await pricer.setRows(null), { version: versionB, changed: false });
  assert.deepEqual(await pricer.setRows([]), { version: versionB, changed: false });
  assert.equal(pricer.version(), versionB);
});

test('a call with no timestamp or no model is versioned but unpriced, and never throws', async () => {
  const pricer = createLedgerPricer();
  await pricer.setRows(fallbackPricingRows());
  const version = pricer.version();
  assert.deepEqual(pricer.price(ledgerCall({ ts: 0 })), { cost_micros: null, price_version: version });
  assert.deepEqual(pricer.price(ledgerCall({ ts: Number.NaN })), { cost_micros: null, price_version: version });
  assert.deepEqual(pricer.price(ledgerCall({ model: '' })), { cost_micros: null, price_version: version });
  assert.deepEqual(pricer.price(null), { cost_micros: null, price_version: version });
});

// --- A RECORDED ZERO cache-write count --------------------------------------------------------

test('a Codex call with zero cache writes prices fully (hand-computed, no shared helper)', async () => {
  const pricer = createLedgerPricer();
  await pricer.setRows(fallbackPricingRows());
  const version = pricer.version();

  // Seed row gpt-5.6-terra: $2 in / $12 out / $0.2 cache read / $2.5 cache write per 1M.
  // The Codex row semantics (codex-parse.js): `input` is the non-cached input INCLUDING cache
  // writes, `cache_read` is the cached prefix, `output` already includes reasoning.
  //   inclusive input = 3000 + 2000 = 5000, cache write = 0 (recorded), cache read = 2000,
  //   ordinary input  = 5000 - 2000 - 0 = 3000.
  //   3000*2 + 2000*0.2 + 0*2.5 + 900*12 = 6000 + 400 + 0 + 10800 = 17200  ->  17200 micros
  // (If reasoning (700) were charged a second time the output term would be 1600*12 = 19200.)
  const call = ledgerCall({ provider: 'codex', model: GPT, input: 3000, output: 900, cache_read: 2000, cache_write_5m: 0, cache_write_1h: 0, reasoning: 700 });
  assert.equal(ledgerUsage(call).cache_write_input, 0, 'a recorded zero reaches the canonical usage');
  assert.equal(ledgerUsage(call).input_total, 5000, 'inclusive input is input + cache read');
  assert.equal(ledgerUsage(call).output_total, 900, 'output already carries reasoning');
  assert.equal(ledgerUsage(call).valid, true, 'the canonical usage is self-consistent');
  assert.equal(pricer.price(call).cost_micros, 17200, 'the full cost is computed, not left unknown');
  assert.equal(pricer.price(call).price_version, version);

  // The p1 construction dropped the zero, and that is exactly what left the call unpriced.
  const p1Usage = oldAdapterUsage(call);
  assert.equal(p1Usage.cache_write_input, null, 'the old adapter read a recorded zero as unknown');
  const p1Priced = priceAttempt(await resolverOver(fallbackPricingRows()), {
    provider: 'openai', served_model: GPT, usage: p1Usage, occurred_at: OCCURRED_AT,
  });
  assert.equal(p1Priced.pricing_complete, false, 'the p1 usage cannot be priced');
  assert.equal(p1Priced.unpriced_reason, 'missing_components:ordinary_input+cache_write_unspecified',
    'the p1 usage loses ordinary input because the write bucket became unknown');

  // Nonzero writes keep working exactly as before (the recorded count is a subset of `input`).
  const writes = ledgerCall({ provider: 'codex', model: GPT, input: 3000, output: 900, cache_read: 2000, cache_write_5m: 1000, cache_write_1h: 0, reasoning: 700 });
  assert.equal(ledgerUsage(writes).cache_write_input, 1000);
  // ordinary = 5000 - 2000 - 1000 = 2000 -> 2000*2 + 2000*0.2 + 1000*2.5 + 900*12 = 4000+400+2500+10800 = 17700
  assert.equal(pricer.price(writes).cost_micros, 17700);
});

// --- Conditional context tiers -----------------------------------------------------------------

test('272000 inclusive input stays on the base rate and 272001 moves to the published tier', async () => {
  const pricer = createLedgerPricer();
  await pricer.setRows(SOL_ROWS);
  const version = pricer.version();
  const usageOf = (row) => ledgerUsage(ledgerCall({ provider: 'codex', model: SOL, cache_read: 0, cache_write_5m: 0, cache_write_1h: 0, output: 0, reasoning: 0, ...row }));

  // Exactly at the threshold: base rates. 272000 * 2 = 544000 micros.
  const base = usageOf({ input: 272000 });
  assert.equal(base.input_total, 272000);
  assert.equal(pricer.price(ledgerCall({ provider: 'codex', model: SOL, input: 272000, output: 0, cache_read: 0, cache_write_5m: 0, cache_write_1h: 0, reasoning: 0 })).cost_micros, 544000);

  // One token over: the published long-context rates. 272001 * 4 = 1088004 micros.
  assert.equal(pricer.price(ledgerCall({ provider: 'codex', model: SOL, input: 272001, output: 0, cache_read: 0, cache_write_5m: 0, cache_write_1h: 0, reasoning: 0 })).cost_micros, 1088004);

  // The whole point of the tier: every rate moves, not just input.
  //   ordinary 273001-1000-500 = 271501 -> 1086004
  //   cached         1000 * 0.2         = 200
  //   cache write 5m  500 * 5           = 2500
  //   output          100 * 15          = 1500
  const mixed = pricer.price(ledgerCall({ provider: 'codex', model: SOL, input: 272001, output: 100, cache_read: 1000, cache_write_5m: 500, cache_write_1h: 0, reasoning: 0 }));
  assert.equal(mixed.cost_micros, 1090204);
  assert.equal(mixed.price_version, version);

  // The selection is recorded as evidence (source_version + returned metadata), never as a
  // fabricated applicability dimension: packages/shared/usage-pricing would reject a stamped
  // context_threshold the ledger does not carry.
  const direct = await resolverOver(SOL_ROWS);
  const priced = priceAttempt(direct, { provider: 'openai', served_model: SOL, usage: usageOf({ input: 272001 }), occurred_at: OCCURRED_AT });
  assert.deepEqual(priced.pricing_tier, {
    input_tokens_gt: 272000,
    fields: ['cost_per_1m_cache_read', 'cost_per_1m_cache_write', 'cost_per_1m_input', 'cost_per_1m_output'],
  });
  assert.equal(priced.tariff_snapshot.applicability.context_threshold, null, 'no invented billing dimension');
  assert.equal(Object.hasOwn(priced.tariff_snapshot.applicability, 'context_threshold'), true);

  // A call whose inclusive input is BELOW every threshold reports no tier at all.
  const small = priceAttempt(direct, { provider: 'openai', served_model: SOL, usage: usageOf({ input: 1000 }), occurred_at: OCCURRED_AT });
  assert.equal(small.pricing_tier, null);

  // A caller that supplies no inclusive input keeps the base-rate estimate (documented basis):
  // an unknown context is never assumed to be the long one.
  const noTokens = direct.resolve('openai', SOL, { occurredAt: OCCURRED_AT });
  assert.equal(noTokens.pricing_tier, null, 'an unknown inclusive input is never assumed to be long');
  assert.equal(noTokens.rates.ordinary_input, '2');
  assert.equal(noTokens.rates.generated_output, '10');
});

test('a published zero tier rate is a rate of 0, not an unknown', async () => {
  const zeroRow = [{
    id: 'free-long-context-fixture', provider: 'openai',
    cost_per_1m_input: 2, cost_per_1m_output: 10, cost_per_1m_cache_read: 0.2, cost_per_1m_cache_write: 2.5,
    pricing_tiers: [{ input_tokens_gt: 1000, cost_per_1m_input: '0', cost_per_1m_output: '0', cost_per_1m_cache_read: '0', cost_per_1m_cache_write: '0' }],
  }];
  const pricer = createLedgerPricer();
  await pricer.setRows(zeroRow);
  const call = ledgerCall({ provider: 'codex', model: 'free-long-context-fixture', input: 2000, output: 10, cache_read: 0, cache_write_5m: 0, cache_write_1h: 0, reasoning: 0 });
  const priced = pricer.price(call);
  assert.equal(priced.cost_micros, 0, 'a published 0 rate prices as 0, not null');
  assert.equal(priced.price_version, pricer.version(), 'and it is versioned, so it is not retried');
  // Short of the threshold the row's own base rate still applies.
  //   1000*2 + 10*10 = 2100
  assert.equal(pricer.price(ledgerCall({ provider: 'codex', model: 'free-long-context-fixture', input: 1000, output: 10, cache_read: 0, cache_write_5m: 0, cache_write_1h: 0, reasoning: 0 })).cost_micros, 2100);
});

// Malformed conditional data must never become a silent flat complete
// price. The whole ROW is rejected — by the resolver, and by the payload projection the worker is
// fed — instead of stripping the broken regimes and pricing the row's short-context base rates.
test('a malformed tier collection rejects the row (direct, projected, and via the seed fallback)', async () => {
  const row = {
    id: 'tier-fixture', provider: 'openai',
    cost_per_1m_input: 2, cost_per_1m_output: 10, cost_per_1m_cache_read: 0.2, cost_per_1m_cache_write: 2.5,
  };
  const call = ledgerCall({ provider: 'codex', model: 'tier-fixture', input: 2000, output: 10, cache_read: 0, cache_write_5m: 0, cache_write_1h: 0, reasoning: 0 });
  const cases = [
    ['malformed rate', [{ input_tokens_gt: 1000, cost_per_1m_input: 'not-a-rate', cost_per_1m_output: '15' }]],
    ['threshold only', [{ input_tokens_gt: 1000 }]],
    ['non-integer threshold', [{ input_tokens_gt: 1000.5, cost_per_1m_input: '4', cost_per_1m_output: '15' }]],
    ['zero threshold', [{ input_tokens_gt: 0, cost_per_1m_input: '4', cost_per_1m_output: '15' }]],
    ['missing threshold', [{ cost_per_1m_input: '4', cost_per_1m_output: '15' }]],
    ['not an array', { input_tokens_gt: 1000, cost_per_1m_input: '4' }],
    ['entry not an object', ['nope']],
    ['null entry', [null]],
    ['conflicting duplicate thresholds', [
      { input_tokens_gt: 1000, cost_per_1m_input: '4' },
      { input_tokens_gt: 1000, cost_per_1m_input: '5' },
    ]],
    // A VALID lower regime does not rescue an invalid higher one: the collection is one fact.
    ['valid lower + invalid higher', [
      { input_tokens_gt: 1000, cost_per_1m_input: '4' },
      { input_tokens_gt: 2000, cost_per_1m_input: 'broken' },
    ]],
    ['oversized collection (17)', Array.from({ length: MAX_PRICING_TIERS + 1 }, (_, i) => ({ input_tokens_gt: 1000 * (i + 1), cost_per_1m_input: '4' }))],
  ];
  for (const [label, pricing_tiers] of cases) {
    const malformed = { ...row, pricing_tiers };
    assert.equal(boundedPricingTiers(pricing_tiers), null, `${label}: the collection is invalid`);
    assert.deepEqual(projectPricingRows([malformed]), [], `${label}: the projected row is dropped entirely`);
    const pricer = createLedgerPricer();
    await pricer.setRows([malformed]);
    assert.equal(pricer.price(call).cost_micros, null, `${label}: direct pricing is null, not the flat rate`);
    // The projected row is what the worker actually receives, so the worker must be null too.
    const projected = await resolverOver(projectPricingRows([malformed]));
    const projectedAttempt = priceAttempt(projected, { provider: 'openai', served_model: 'tier-fixture', usage: ledgerUsage(call), occurred_at: OCCURRED_AT });
    // `priceAttempt`'s public result is `cost_usd` + `pricing_basis` (the ledger's `cost_micros`
    // conversion happens one layer up, in the pricer), so an unpriceable projected row is asserted
    // through those fields.
    assert.equal(projectedAttempt.cost_usd, null, `${label}: projected pricing has no cost`);
    assert.equal(projectedAttempt.pricing_basis, 'unknown', `${label}: projected pricing is unknown`);
  }

  // The resolver may still use an INDEPENDENT VALID row: a malformed fetched row for a seed-known
  // model falls through to the seed rather than pricing the broken row's flat rates.
  const pricer = createLedgerPricer();
  await pricer.setRows([{ id: OPUS, provider: 'anthropic', cost_per_1m_input: 5, cost_per_1m_output: 25, cost_per_1m_cache_read: 0.5, cost_per_1m_cache_write: 6.25, pricing_tiers: [{ input_tokens_gt: 1000, cost_per_1m_input: 'x' }] }]);
  assert.equal(pricer.price(ledgerCall({ model: OPUS })).cost_micros, 77250, 'the seed row prices instead');

  // A VALID partial regime is NOT malformed: it prices with the regime's published input and the
  // row's own published output rate.
  const partial = createLedgerPricer();
  await partial.setRows([{ ...row, pricing_tiers: [{ input_tokens_gt: 1000, cost_per_1m_input: '4' }] }]);
  // ordinary = 2000 * 4 = 8000; output = 10 * 10 = 100; zero cache tokens -> 0  ==>  8100
  assert.equal(partial.price(call).cost_micros, 8100, 'a published subset still prices');
  const resolvedPartial = await resolverOver([{ ...row, pricing_tiers: [{ input_tokens_gt: 1000, cost_per_1m_input: '4' }] }]);
  const evidence = priceAttempt(resolvedPartial, { provider: 'openai', served_model: 'tier-fixture', usage: ledgerUsage(call), occurred_at: OCCURRED_AT });
  assert.deepEqual(evidence.pricing_tier, { input_tokens_gt: 1000, fields: ['cost_per_1m_input'] });
  assert.equal(evidence.tariff_snapshot.rates.generated_output, '10', 'the row keeps its published output rate');

  // A row with NO conditional definitions at all is untouched: it prices at its flat rates.
  const flat = createLedgerPricer();
  await flat.setRows([{ ...row, pricing_tiers: [] }]);
  // 2000 * 2 + 10 * 10 = 4100
  assert.equal(flat.price(call).cost_micros, 4100, 'no definitions means the legacy flat price');
});

test('MAX_PRICING_TIERS is a hard ceiling — 16 regimes accepted, 17 reject the row', async () => {
  const row = {
    id: 'many-tier-fixture', provider: 'openai',
    cost_per_1m_input: 2, cost_per_1m_output: 10, cost_per_1m_cache_read: 0.2, cost_per_1m_cache_write: 2.5,
  };
  const tiers = (n) => Array.from({ length: n }, (_, i) => ({ input_tokens_gt: 1000 * (i + 1), cost_per_1m_input: String(i + 1) }));
  assert.equal(MAX_PRICING_TIERS, 16, 'the documented ceiling');
  assert.equal(boundedPricingTiers(tiers(MAX_PRICING_TIERS)).length, MAX_PRICING_TIERS, '16 valid regimes are accepted');
  assert.equal(boundedPricingTiers(tiers(MAX_PRICING_TIERS + 1)), null, '17 is invalid as a whole, never truncated to 16');

  const call = ledgerCall({ provider: 'codex', model: 'many-tier-fixture', input: 17000, output: 0, cache_read: 0, cache_write_5m: 0, cache_write_1h: 0, reasoning: 0 });
  // The highest qualifying regime wins: 17000 tokens above the 16000 threshold * $16 = 272000
  const accepted = createLedgerPricer();
  await accepted.setRows([{ ...row, pricing_tiers: tiers(MAX_PRICING_TIERS) }]);
  assert.equal(accepted.price(call).cost_micros, 272000);
  // Overflow is not "keep the first 16": the row is rejected outright.
  const rejected = createLedgerPricer();
  await rejected.setRows([{ ...row, pricing_tiers: tiers(MAX_PRICING_TIERS + 1) }]);
  assert.equal(rejected.price(call).cost_micros, null);
  assert.deepEqual(projectPricingRows([{ ...row, pricing_tiers: tiers(MAX_PRICING_TIERS + 1) }]), []);
});

// The derived 1h write rate must follow the SELECTED context input.
test('Anthropic 1h writes stay 2x the APPLICABLE input after a long-context regime applies', async () => {
  const LONG_1H = 'claude-sonnet-4-20250514-v1:0';
  const row = {
    id: LONG_1H, provider: 'anthropic',
    cost_per_1m_input: 3, cost_per_1m_output: 15,
    cost_per_1m_cache_read: 0.3, cost_per_1m_cache_write: 3.75,
    pricing_tiers: [{
      input_tokens_gt: 200000,
      cost_per_1m_input: '6', cost_per_1m_output: '22.5',
      cost_per_1m_cache_read: '0.6', cost_per_1m_cache_write: '7.5',
    }],
  };
  const pricer = createLedgerPricer();
  await pricer.setRows([row]);

  // inclusive input = 200000 + 500 read + 500 (5m) + 1000 (1h) = 202000 -> the long regime applies
  // (202000 > the 200000 threshold).
  //   ordinary 200000 * 6      = 1200000   (202000 - 500 read - 1500 write)
  //   cached      500 * 0.6    =     300
  //   write 5m    500 * 7.5    =    3750
  //   write 1h   1000 * 2*6    =   12000   <- derived from the SELECTED $6 input, not the base $3
  //   output       10 * 22.5   =     225
  //                              = 1216275 micros
  const longCall = ledgerCall({ model: LONG_1H, input: 200000, output: 10, cache_read: 500, cache_write_5m: 500, cache_write_1h: 1000 });
  assert.equal(ledgerUsage(longCall).input_total, 202000);
  assert.equal(pricer.price(longCall).cost_micros, 1216275);

  // Short of the threshold nothing changes: base $3 input and 1h derived from it (2*3 = 6).
  //   1000 * 3 + 1000 * 6 = 9000
  const shortCall = ledgerCall({ model: LONG_1H, input: 1000, output: 0, cache_read: 0, cache_write_5m: 0, cache_write_1h: 1000 });
  assert.equal(ledgerUsage(shortCall).input_total, 2000);
  assert.equal(pricer.price(shortCall).cost_micros, 9000);

  // An EXPLICIT 1h rate is never replaced by the derived one, tier or no tier.
  const explicit = createLedgerPricer();
  await explicit.setRows([{ ...row, cost_per_1m_cache_write_1h: 99 }]);
  //   1200000 + 300 + 3750 + 1000 * 99 + 225 = 1303275
  assert.equal(explicit.price(longCall).cost_micros, 1303275);
});

// Unrecorded counts are unknown, not recorded zeros.
test('an unrecorded cache-write count cannot produce a complete price', async () => {
  const pricer = createLedgerPricer();
  await pricer.setRows(fallbackPricingRows());
  const version = pricer.version();
  // `ts: TS` is required: without a timestamp the pricer short-circuits to `{null, null}` before it
  // ever looks at the usage, which would make every case below pass for the wrong reason.
  const base = { provider: 'codex', model: GPT, ts: TS, input: 3000, output: 900, cache_read: 2000, cache_write_1h: 0, reasoning: 700 };

  // Positive control: a RECORDED zero is evidence, and the call prices in full.
  assert.equal(pricer.price({ ...base, cache_write_5m: 0 }).cost_micros, 17200);

  // Everything that is not a recorded non-negative integer is UNKNOWN: no complete price, and the
  // call is still versioned so the bounded reprice pass owns it.
  for (const unrecorded of [undefined, null, '', 'not-a-number', Number.NaN, Number.POSITIVE_INFINITY, -1, 1.5]) {
    const call = { ...base, cache_write_5m: unrecorded };
    assert.equal(ledgerUsage(call).cache_write_input, null, `cache write is unknown for ${String(unrecorded)}`);
    assert.deepEqual(pricer.price(call), { cost_micros: null, price_version: version }, `no price for ${String(unrecorded)}`);
  }
  // The acceptance rule is packages/shared/usage-contract.js's `tokenCount`: an ACTUAL number that is a
  // non-negative safe integer. Nothing is coerced, so a boolean, an array, an object or a numeric
  // string is not a count — `Number('0')`, `Number(true)`, `Number([])` and `Number([0])` are all
  // 0, which is exactly the manufactured count this rejects.
  for (const notANumber of [true, false, '0', ' 0 ', '1000', '0x10', [0], [], {}, [1000]]) {
    const call = { ...base, cache_write_5m: notANumber };
    assert.equal(ledgerUsage(call).cache_write_input, null, `not recorded: ${JSON.stringify(notANumber)}`);
    assert.equal(pricer.price(call).cost_micros, null, `no price for ${JSON.stringify(notANumber)}`);
  }
  // ... while the literal NUMERIC 0 stays a recorded zero.
  assert.equal(ledgerUsage({ ...base, cache_write_5m: 0 }).cache_write_input, 0);
  // A missing KEY is unrecorded too (not the same as a recorded zero).
  const { cache_write_5m: _omitted, ...withoutKey } = base;
  assert.equal(ledgerUsage(withoutKey).cache_write_input, null);
  assert.equal(pricer.price(withoutKey).cost_micros, null);

  // Valid nonzero writes keep working: ordinary 3000-1000 = 2000
  //   2000*2 + 2000*0.2 + 1000*2.5 + 900*12 = 4000 + 400 + 2500 + 10800 = 17700
  assert.equal(pricer.price({ ...base, cache_write_5m: 1000 }).cost_micros, 17700);

  // The same rule holds on the Claude face: an unrecorded write bucket is unknown, not zero.
  const claudeCall = ledgerCall({ cache_write_5m: null });
  assert.equal(ledgerUsage(claudeCall).cache_write_input, null);
  assert.equal(pricer.price(claudeCall).cost_micros, null);
});

// Micro-dollars come from exact decimal half-up.
test('micro-dollars are rounded from the exact decimal, never from a float multiply', async () => {
  // Exact ties round half-up, and the value is an integer before it is ever a Number.
  assert.equal(microsFromCostDecimal('0'), 0);
  assert.equal(microsFromCostDecimal('0.000001'), 1);
  assert.equal(microsFromCostDecimal('0.0000015'), 2);
  assert.equal(microsFromCostDecimal('0.0000025'), 3);
  assert.equal(microsFromCostDecimal('0.0078125'), 7813);
  // The binary-float pitfall: 7812.4999999999999999999 micros is strictly BELOW the tie, so the
  // exact conversion must say 7812. `Math.round(Number(x) * 1e6)` cannot: Number() of this decimal
  // is the exactly-representable tie 1/128 = 0.0078125, whose float product is exactly 7812.5, and
  // Math.round sends a .5 up — i.e. the float path invents a micro that the total never had.
  assert.equal(microsFromCostDecimal('0.0078124999999999999999'), 7812);
  assert.equal(microsFromCostDecimal('0.0078125000000000000001'), 7813);
  // A NEGATIVE total is never free, at any magnitude: the exact division truncates toward zero, so
  // '-0.0000001' would otherwise come out as 0 micros and '-0.0000005' as -1. Non-negativity is
  // therefore validated BEFORE the division (a negative is not a price, however small).
  for (const negative of ['-0.0000001', '-0.0000005', '-0.000001', '-1', '-1e-7', '-0.0000000000000000001', -0.5, -1]) {
    assert.equal(microsFromCostDecimal(negative), null, `negative total: ${String(negative)}`);
  }
  // Unusable or unsafe totals are null — never a rounded approximation.
  for (const unusable of [null, '', 'not-a-decimal', '1e-6', '-0.000001', '9007199254.740993', '92233720368547758.08']) {
    assert.equal(microsFromCostDecimal(unusable), null, `unusable: ${String(unusable)}`);
  }

  // Reachable through the pricer: 15625 tokens at $0.5/M is exactly 7812.5 micros -> 7813.
  const halfMicro = createLedgerPricer();
  await halfMicro.setRows([{ id: 'half-micro-fixture', provider: 'anthropic', cost_per_1m_input: 0.5, cost_per_1m_output: 0, cost_per_1m_cache_read: 0, cost_per_1m_cache_write: 0 }]);
  const call = ledgerCall({ model: 'half-micro-fixture', input: 15625, output: 0, cache_read: 0, cache_write_5m: 0, cache_write_1h: 0, reasoning: 0 });
  assert.equal(halfMicro.price(call).cost_micros, 7813);
  // ... and a non-tie control on the same row: 15625*0.4 = 6250 exactly.
  const exact = createLedgerPricer();
  await exact.setRows([{ id: 'exact-micro-fixture', provider: 'anthropic', cost_per_1m_input: 0.4, cost_per_1m_output: 0, cost_per_1m_cache_read: 0, cost_per_1m_cache_write: 0 }]);
  assert.equal(exact.price(ledgerCall({ model: 'exact-micro-fixture', input: 15625, output: 0, cache_read: 0, cache_write_5m: 0, cache_write_1h: 0, reasoning: 0 })).cost_micros, 6250);
});

test('an explicit live row wins over the seed, tiers included', async () => {
  const pricer = createLedgerPricer();
  // The seed's claude-opus-4-6 is 5/25/0.5/6.25; this catalog says 7/35/0.7/8.75.
  await pricer.setRows([{ id: OPUS, provider: 'anthropic', cost_per_1m_input: 7, cost_per_1m_output: 35, cost_per_1m_cache_read: 0.7, cost_per_1m_cache_write: 8.75 }]);
  // 1000*7 + 2000*0.7 + 3000*8.75 + 4000*(2*7) + 500*35 = 7000+1400+26250+56000+17500 = 108150
  assert.equal(pricer.price(ledgerCall({ model: OPUS })).cost_micros, 108150);
  assert.notEqual(pricer.price(ledgerCall({ model: OPUS })).cost_micros, 77250, 'not the seed price');
});

// --- Store-level repricing helpers -----------------------------------------------------------

function claudeAssistant({ id, requestId, ts, model, input = 100, output = 5 }) {
  return {
    type: 'assistant',
    requestId,
    timestamp: ts,
    message: {
      id,
      model,
      stop_reason: 'end_turn',
      usage: { input_tokens: input, output_tokens: output, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
      content: [],
    },
  };
}

function writeSession(file, records) {
  fs.writeFileSync(file, records.map((record) => JSON.stringify(record)).join('\n') + '\n');
}

// Two sessions x two models (4 calls), all priced by `pricer`.
function ingestCorpus(store, dir, pricer) {
  const ingestor = createUsageIngestor({ store, pricer });
  const files = [];
  for (const session of ['sess-a', 'sess-b']) {
    const file = path.join(dir, session + '.jsonl');
    writeSession(file, [
      claudeAssistant({ id: 'msg_' + session + '_opus', requestId: 'req_' + session + '_opus', ts: OCCURRED_AT, model: OPUS }),
      claudeAssistant({ id: 'msg_' + session + '_sonnet', requestId: 'req_' + session + '_sonnet', ts: OCCURRED_AT, model: SONNET }),
    ]);
    files.push(file);
  }
  for (const file of files) {
    const res = ingestor.ingestFile(file);
    assert.equal(res.calls, 2, path.basename(file) + ' produced two calls');
  }
}

function rowsFor(sonnetInput) {
  return [
    { id: OPUS, provider: 'anthropic', cost_per_1m_input: 5, cost_per_1m_output: 25, cost_per_1m_cache_read: 0.5, cost_per_1m_cache_write: 6.25 },
    { id: SONNET, provider: 'anthropic', cost_per_1m_input: sonnetInput, cost_per_1m_output: 15, cost_per_1m_cache_read: 0.3, cost_per_1m_cache_write: 3.75 },
  ];
}

function driveRepricePass(store, pricer, limit) {
  let afterKey = '';
  let rounds = 0;
  let updated = 0;
  for (;;) {
    const res = store.repriceBatch({ afterKey, limit, version: pricer.version(), priceFn: (row) => pricer.price(row) });
    rounds += 1;
    updated += res.updated;
    afterKey = res.lastKey;
    if (afterKey === null) return { rounds, updated };
    assert.ok(rounds < 50, 'the pass terminates');
  }
}

test('a changed rate reprices only the affected rows and the rollups in one pass', async () => {
  const dir = makeDir('usage-ledger-pricing-b-');
  const store = open(path.join(dir, 'usage.db'));
  const pricer = createLedgerPricer();

  await pricer.setRows(rowsFor(3));
  ingestCorpus(store, dir, pricer);
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM usage_calls').get().n, 4);

  const versionA = pricer.version();
  const costRowsA = store.db.prepare('SELECT call_key, model, cost_micros, price_version FROM usage_calls ORDER BY call_key').all();
  assert.equal(costRowsA.length, 4);
  for (const row of costRowsA) {
    assert.equal(row.price_version, versionA);
    assert.ok(Number.isInteger(row.cost_micros) && row.cost_micros > 0, row.call_key + ' is priced');
  }
  const opusCostA = costRowsA.find((row) => row.model === OPUS).cost_micros;
  const sonnetCostA = costRowsA.find((row) => row.model === SONNET).cost_micros;

  // Rows B raise ONLY the Sonnet input rate.
  await pricer.setRows(rowsFor(6));
  const versionB = pricer.version();
  assert.notEqual(versionB, versionA);
  assert.equal(store.stalePriceCount(versionB), 4, 'every row is stale for the new version');

  // limit 3 < 4 rows: the keyset pass needs two rounds and never re-scans.
  const pass = driveRepricePass(store, pricer, 3);
  assert.equal(pass.rounds, 2, 'four rows in two limit-3 rounds');
  assert.equal(pass.updated, 4);

  const costRowsB = store.db.prepare('SELECT call_key, model, cost_micros, price_version FROM usage_calls ORDER BY call_key').all();
  for (const row of costRowsB) assert.equal(row.price_version, versionB, row.call_key + ' carries version B');
  const opusCostB = costRowsB.find((row) => row.model === OPUS).cost_micros;
  const sonnetCostB = costRowsB.find((row) => row.model === SONNET).cost_micros;
  assert.equal(opusCostB, opusCostA, 'the unchanged model keeps its cost');
  assert.notEqual(sonnetCostB, sonnetCostA, 'the changed model gets the new cost');
  assert.equal(store.stalePriceCount(versionB), 0);

  // Rollups agree with a fresh SUM over the calls, per (session, model).
  const rollup = store.db.prepare('SELECT session_id, model, cost_micros FROM usage_rollup WHERE model IN (?, ?) ORDER BY 1, 2').all(OPUS, SONNET);
  const sums = store.db.prepare('SELECT session_id, model, sum(cost_micros) AS cost_micros FROM usage_calls WHERE model IN (?, ?) GROUP BY 1, 2 ORDER BY 1, 2').all(OPUS, SONNET);
  assert.equal(rollup.length, 4, 'two sessions x two models');
  assert.deepEqual(rollup, sums);

  // A second pass over the same version updates nothing, however many rounds its keyset
  // scan takes (the round count is a limit artifact, the UPDATED count is the contract).
  const secondPass = driveRepricePass(store, pricer, 3);
  assert.equal(secondPass.updated, 0, 'a settled version reprices nothing');
});

test('calls ingested before any live rows price from the seed, then the live rows take over', async () => {
  const dir = makeDir('usage-ledger-pricing-pending-');
  const store = open(path.join(dir, 'usage.db'));
  const pricer = createLedgerPricer();
  const seedVersion = pricer.version();
  assert.ok(seedVersion, 'the pricer carries a seed version before main posts anything');

  ingestCorpus(store, dir, pricer);
  const pricedFromSeed = store.db.prepare('SELECT count(*) AS n FROM usage_calls WHERE cost_micros IS NOT NULL AND price_version = ?').get(seedVersion).n;
  assert.equal(pricedFromSeed, 4, 'the seed prices every call it knows');
  const rollup = store.db.prepare('SELECT sum(unpriced_calls) AS n, sum(calls) AS calls FROM usage_rollup').get();
  assert.equal(rollup.n, 0, 'the rollup counts no unpriced calls');
  assert.equal(rollup.calls, 4);

  // The live catalog replaces the seed as one version change plus one bounded pass — never a
  // second, differently-derived price for the same call.
  const liveVersion = (await pricer.setRows(rowsFor(3))).version;
  assert.notEqual(liveVersion, seedVersion);
  assert.equal(store.stalePriceCount(liveVersion), 4, 'every live-priced call is stale');
  assert.equal(driveRepricePass(store, pricer, 1000).updated, 4);
  const stillUnpriced = store.db.prepare('SELECT count(*) AS n FROM usage_calls WHERE cost_micros IS NULL').get().n;
  assert.equal(stillUnpriced, 0, 'the pass leaves nothing pending');
  const pricedRollup = store.db.prepare('SELECT sum(unpriced_calls) AS n FROM usage_rollup').get().n;
  assert.equal(pricedRollup, 0);
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM usage_calls WHERE price_version = ?').get(liveVersion).n, 4);
});

test('one reprice pass repairs historical p1 rows with a NULL cost on the SAME rows', async () => {
  const dir = makeDir('usage-ledger-pricing-p1-repair-');
  const store = open(path.join(dir, 'usage.db'));
  const pricer = createLedgerPricer();
  const rows = rowsFor(3);
  await pricer.setRows(rows);
  const version = pricer.version();
  ingestCorpus(store, dir, pricer);

  const TOKENS = 'sum(input) AS input, sum(output) AS output, sum(cache_read) AS cache_read, sum(cache_write_5m) AS cache_write_5m, sum(cache_write_1h) AS cache_write_1h, sum(reasoning) AS reasoning';
  const before = store.db.prepare(`SELECT call_key, model, cost_micros FROM usage_calls ORDER BY call_key`).all();
  const tokensBefore = store.db.prepare(`SELECT ${TOKENS} FROM usage_calls`).get();
  assert.equal(before.length, 4);
  for (const row of before) assert.ok(Number.isInteger(row.cost_micros), row.call_key + ' starts priced');

  // Exactly the historical shape the p1 algorithm left behind: a version, no cost.
  store.db.prepare("UPDATE usage_calls SET cost_micros = NULL, price_version = 'p1:0000000000000000'").run();
  assert.equal(store.stalePriceCount(version), 4, 'a p1 row is stale for the p2 version');

  // Nothing about the rows or the catalog changed — only the algorithm revision did.
  assert.deepEqual((await pricer.setRows(rows)).changed, false, 'the same rows are not a new version');
  assert.equal(pricer.version(), version);

  assert.equal(driveRepricePass(store, pricer, 3).updated, 4);
  const after = store.db.prepare(`SELECT call_key, model, cost_micros, price_version FROM usage_calls ORDER BY call_key`).all();
  assert.deepEqual(
    after.map((row) => ({ call_key: row.call_key, model: row.model, cost_micros: row.cost_micros })),
    before.map((row) => ({ call_key: row.call_key, model: row.model, cost_micros: row.cost_micros })),
    'the repaired costs equal the costs the same rows produced before',
  );
  for (const row of after) assert.equal(row.price_version, version);

  // Repricing is a cost fact, never a token fact: the counts are byte-identical, and a settled
  // version updates nothing on a second pass (no loop, no drift).
  assert.deepEqual(store.db.prepare(`SELECT ${TOKENS} FROM usage_calls`).get(), tokensBefore);
  assert.equal(driveRepricePass(store, pricer, 3).updated, 0, 'a settled version reprices nothing');
  assert.deepEqual(store.db.prepare(`SELECT ${TOKENS} FROM usage_calls`).get(), tokensBefore);
});

// --- The latest cost-state line per session is stored ----------------------------------------

test('the LATEST cost-state line per session is stored', () => {
  const dir = makeDir('usage-ledger-pricing-c-');
  const store = open(path.join(dir, 'usage.db'));
  const file = path.join(dir, 'sess-c.jsonl');
  const modelUsageFirst = {};
  modelUsageFirst[OPUS] = { inputTokens: 800 };
  const modelUsageSecond = {};
  modelUsageSecond[SONNET] = { inputTokens: 200 };
  writeSession(file, [
    claudeAssistant({ id: 'msg_c1', requestId: 'req_c1', ts: OCCURRED_AT, model: OPUS }),
    { type: 'cost-state', sessionId: 'sess-c', totalCostUSD: 1.25, modelUsage: modelUsageFirst },
    claudeAssistant({ id: 'msg_c2', requestId: 'req_c2', ts: OCCURRED_AT, model: SONNET }),
    { type: 'cost-state', sessionId: 'sess-c', totalCostUSD: 4.5, modelUsage: modelUsageSecond },
  ]);

  const ingestor = createUsageIngestor({ store });
  const res = ingestor.ingestFile(file);
  assert.equal(res.calls, 2);

  const reported = store.db.prepare('SELECT * FROM usage_session_reported WHERE session_id = ?').get('sess-c');
  assert.ok(reported, 'the reported row exists');
  assert.equal(reported.total_cost_usd, 4.5, 'the later cost-state wins');
  assert.equal(JSON.parse(reported.model_usage_json)[SONNET].inputTokens, 200);
});

// --- wiring ------------------------------------------------------------------

test('ledgerUsage/ledgerProvider rebuild the canonical usage the old adapters fed', async () => {
  for (const call of [ledgerCall({ provider: 'claude' }), ledgerCall({ provider: 'codex', model: GPT, input: 3000, output: 900, cache_write_5m: 1000, reasoning: 700 })]) {
    assert.deepEqual(ledgerUsage(call), oldAdapterUsage(call));
  }
  // The one deliberate divergence: a recorded zero cache-write count is passed
  // through, where the old adapter construction omitted the key and made the bucket unknown.
  const zeroWrites = ledgerCall({ provider: 'codex', model: GPT, cache_write_5m: 0, cache_write_1h: 0 });
  assert.equal(ledgerUsage(zeroWrites).cache_write_input, 0);
  assert.equal(oldAdapterUsage(zeroWrites).cache_write_input, null);
  assert.equal(ledgerProvider({ provider: 'claude', model: OPUS }), 'anthropic');
  assert.equal(ledgerProvider({ provider: 'claude', model: 'gpt-4o' }), 'openai');
  assert.equal(ledgerProvider({ provider: 'codex', model: GPT }), 'openai');
});

'use strict';

// Test fixture:
// a deterministic live-scale identity-row generator for tests-integration only.

// Identity fix: an earlier fixture reused the worker-projection fixture's row/provider counts
// but its 8-identity template set and ~16-char model ids UNDERSTATED the two
// dimensions that actually drive THIS payload's size -- an identity header
// (identity_id/maker/family/version/tier/display_name) is emitted once per
// GROUP, and there are far more groups than 8:
//   distinct identity_id count: 602 (packages/agent/data/model-identity.golden.json)
//   model_id LENGTH buckets, by tens: <10:162, 10-19:948, 20-29:1380,
//     30-39:947, 40-49:440, 50-59:73, 60+:14 (mean 26.6)
//   registry id mean 65.9, provider_id mean 38.3, display_name mean 24.3
// Every row below is derived deterministically from those counts (bucketed
// round-robin lengths, no Math.random) so a re-run always measures the same
// bytes -- never a second hand-shrunk guess.
const IDENTITY_FIXTURE_MAKERS = [
  'anthropic', 'zai', 'openai', 'alibaba', 'deepseek', 'moonshot', 'google', 'mistral', 'xai', 'amazon', 'cohere', 'ai21',
];
const IDENTITY_FIXTURE_COUNT = 602;
const IDENTITY_FIXTURE_PROVIDER_ID_MEAN = 38.3;
const IDENTITY_FIXTURE_DISPLAY_NAME_LEN = 24; // target mean 24.3, rounded down (no fractional chars)
const IDENTITY_FIXTURE_MODEL_ID_LENGTH_BUCKETS = [
  { count: 162, lo: 4, hi: 9 },
  { count: 948, lo: 10, hi: 19 },
  { count: 1380, lo: 20, hi: 29 },
  { count: 947, lo: 30, hi: 39 },
  { count: 440, lo: 40, hi: 49 },
  { count: 73, lo: 50, hi: 59 },
  { count: 14, lo: 60, hi: 73 },
];
const IDENTITY_FIXTURE_PAD_CHARS = 'abcdefghijklmnopqrstuvwxyz0123456789';

// Pads (never truncates below the base's own uniqueness-bearing prefix,
// since every caller here only pads UP from a short base) a string to an
// exact target length with a fixed, deterministic filler charset.
function _padIdentityFixtureString(base, targetLen) {
  if (base.length >= targetLen) return base.slice(0, targetLen);
  let out = base;
  let i = 0;
  while (out.length < targetLen) {
    out += IDENTITY_FIXTURE_PAD_CHARS[(out.length + i) % IDENTITY_FIXTURE_PAD_CHARS.length];
    i += 1;
  }
  return out;
}

// One length per row, bucket order preserved, cycling each bucket's own
// [lo, hi] range round-robin -- length TOTAL_ROWS when the bucket counts sum
// to it (3,964 here, matching the census exactly).
function _buildIdentityFixtureModelIdLengths() {
  const lengths = [];
  for (const bucket of IDENTITY_FIXTURE_MODEL_ID_LENGTH_BUCKETS) {
    const span = bucket.hi - bucket.lo + 1;
    for (let i = 0; i < bucket.count; i += 1) lengths.push(bucket.lo + (i % span));
  }
  return lengths;
}

// Integer per-provider id lengths summing to round(targetMean * count) --
// split between two adjacent lengths (the fixture asks for a MEAN, not a shape),
// deterministic, no Math.random.
function _buildIdentityFixtureProviderIds(providerCount, targetMean) {
  const totalChars = Math.round(targetMean * providerCount);
  const base = Math.floor(totalChars / providerCount);
  const remainder = totalChars - base * providerCount; // this many providers get base+1
  const ids = [];
  for (let p = 0; p < providerCount; p += 1) {
    const len = p < remainder ? base + 1 : base;
    const hex = ((p * 2654435761) % 0xffffff).toString(16).padStart(6, '0');
    ids.push(_padIdentityFixtureString(`pk-int-t${p}-${hex}`, len));
  }
  return ids;
}

function generateLiveScaleIdentityFixtureRows() {
  const TOTAL_ROWS = 3964;
  const PROVIDER_COUNT = 42;
  const providerIds = _buildIdentityFixtureProviderIds(PROVIDER_COUNT, IDENTITY_FIXTURE_PROVIDER_ID_MEAN);
  const modelIdLengths = _buildIdentityFixtureModelIdLengths();

  const rows = [];
  for (let n = 0; n < TOTAL_ROWS; n += 1) {
    const providerIndex = n % PROVIDER_COUNT;
    const providerId = providerIds[providerIndex];
    // Per-provider local row index (unique within this provider's own rows,
    // which is all registry_id's `${provider_id}:${model_id}` uniqueness
    // needs) -- n cycles providerIndex every PROVIDER_COUNT steps, so this
    // increments by exactly 1 each time n returns to the same provider.
    const localIndex = Math.floor(n / PROVIDER_COUNT);

    const identityIndex = n % IDENTITY_FIXTURE_COUNT;
    const maker = IDENTITY_FIXTURE_MAKERS[identityIndex % IDENTITY_FIXTURE_MAKERS.length];
    const family = `fam${identityIndex}`;
    const version = `${1 + (identityIndex % 9)}.${identityIndex % 10}`;
    const tier = identityIndex % 4 === 0 ? 'flash' : '';
    const identityId = `${maker}/${family}-${version}${tier ? `-${tier}` : ''}`;
    const displayName = _padIdentityFixtureString(`${maker} ${family} ${version}`, IDENTITY_FIXTURE_DISPLAY_NAME_LEN);

    const modelId = _padIdentityFixtureString(`m${String(localIndex).padStart(2, '0')}`, modelIdLengths[n]);

    rows.push({
      registry_id: `${providerId}:${modelId}`,
      provider_id: providerId,
      provider_type: 'openai',
      model_id: modelId,
      identity_id: identityId,
      maker,
      family,
      version,
      tier,
      display_name: displayName,
      kind: 'model',
      variant: '',
      revision: '',
      region: '',
      status: 'grammar',
      confidence: 1.0,
    });
  }
  return { rows, providerCount: PROVIDER_COUNT, identityCount: IDENTITY_FIXTURE_COUNT };
}

module.exports = { generateLiveScaleIdentityFixtureRows };

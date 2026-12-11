'use strict';

// Negative cache for provider/model failures that are PERMANENT and
// CONFIG-CAUSED (e.g. "this model needs 30-day data retention, which this
// workspace does not have enabled"). This is deliberately NOT a circuit
// breaker: see provider-health-state.js for the time-windowed, self-healing
// breaker meant for transient infra flakiness on a shared dependency.
//
// Design rule: standard circuit-breaker guidance
// assumes many instances hammering a shared dependency, where a timed
// half-open probe is the right cure. This is a single-user desktop harness
// at ~1 QPS — it cannot overload the provider — and a timed probe is
// actively WRONG for entitlement failures: the account's data-retention
// setting will not change on its own in five minutes. So this cache has
// NO TTL and NO half-open probe. The only way an entry clears is a
// configuration change: model switched, credential changed, catalog
// re-synced, or an explicit user "I fixed it" (clearPermanentFailure).

const NEGATIVE_CACHE_KV_KEY = 'provider_model_negative_cache';

function canonicalProvider(value) {
  return String(value || '').trim().toLowerCase();
}

function canonicalModel(value) {
  return String(value || '').trim().toLowerCase();
}

function cacheKey(provider, model) {
  return `${canonicalProvider(provider)}:${canonicalModel(model)}`;
}

// Default clock reads the real wall clock. Every function below accepts an
// optional `{ clock }` with a `.now()` returning milliseconds, so
// ("advance time 24h, still blocked") can be proven without sleeping and
// without any timer existing in the product code to fake out.
const REAL_CLOCK = Object.freeze({ now: () => Date.now() });

function resolveClock(opts) {
  return (opts && opts.clock && typeof opts.clock.now === 'function') ? opts.clock : REAL_CLOCK;
}

function loadBrain(opts) {
  if (opts && opts.brain) return opts.brain;
  try { return require('../lib/brain-events').getBrainCapabilities(); } catch { return null; }
}

function parseMap(brain) {
  if (!brain || typeof brain.getKv !== 'function') return {};
  try {
    const raw = brain.getKv(NEGATIVE_CACHE_KV_KEY);
    const parsed = raw ? JSON.parse(raw) : {};
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function writeMap(brain, map) {
  if (!brain || typeof brain.setKv !== 'function') return false;
  brain.setKv(NEGATIVE_CACHE_KV_KEY, JSON.stringify(map || {}));
  return true;
}

// --- Predicate for "permanent enough to block" -----------------------------
//
// We do NOT blanket-block every `model_unavailable` classification — a
// transient routing blip (a model temporarily missing from a provider's
// route table) must not permanently disable it. Instead we key
// strictly on `signatureCode`: only the curated, provider-specific
// signatures in provider-error.js's PROVIDER_ERROR_SIGNATURES table that are
// explicitly marked `permanent: true` (currently just
// MODEL_REQUIRES_DATA_RETENTION) are eligible to create a block. Everything
// else — including an unmatched/prose-only `model_unavailable` — is refused.
let _permanentSignatureCodes = null;
function permanentSignatureCodes() {
  if (_permanentSignatureCodes) return _permanentSignatureCodes;
  const { PROVIDER_ERROR_SIGNATURES } = require('./provider-error');
  const codes = new Set();
  const remediationByCode = new Map();
  for (const sig of PROVIDER_ERROR_SIGNATURES || []) {
    if (sig && sig.permanent === true && sig.code) {
      codes.add(String(sig.code));
      remediationByCode.set(String(sig.code), {
        label: sig.actionLabel || null,
        url: sig.actionUrl || null,
      });
    }
  }
  _permanentSignatureCodes = { codes, remediationByCode };
  return _permanentSignatureCodes;
}

/**
 * The exported predicate: is this (signatureCode) permanent enough to block
 * further calls to this provider/model? Exported so callers and tests can
 * ask the same question the cache asks internally, without duplicating the
 * signature-table lookup.
 */
function isPermanentBlockCode(code) {
  if (!code) return false;
  return permanentSignatureCodes().codes.has(String(code));
}

function remediationForCode(code) {
  return permanentSignatureCodes().remediationByCode.get(String(code || '')) || null;
}

// --- Public API --------------------------------------------------------

/**
 * Record a permanent, config-caused failure. Returns true if a block was
 * recorded, false if the predicate above rejected it (nothing is written —
 * this function is deliberately a no-op for anything that isn't in the
 * curated permanent-signature table).
 */
function recordPermanentFailure({ provider, model, code, message, configFingerprint, clock, brain: brainOpt } = {}) {
  if (!isPermanentBlockCode(code)) return false;
  const brain = loadBrain({ brain: brainOpt });
  if (!brain) return false;
  const map = parseMap(brain);
  const key = cacheKey(provider, model);
  const nowIso = new Date(resolveClock({ clock }).now()).toISOString();
  const existing = map[key];
  map[key] = {
    provider: canonicalProvider(provider),
    model: canonicalModel(model),
    code: String(code),
    message: String(message || '').slice(0, 2000),
    remediation: remediationForCode(code),
    config_fingerprint: String(configFingerprint || ''),
    recorded_at: existing?.recorded_at || nowIso,
    updated_at: nowIso,
  };
  return writeMap(brain, map);
}

/**
 * Look up whether provider/model is currently blocked FOR the given
 * configFingerprint. A stored entry whose fingerprint no longer matches the
 * caller's current fingerprint is treated as not-blocked (this is how
 * "switch model / rotate key / re-sync catalog" invalidation works, without
 * needing to enumerate and delete every stale entry).
 *
 * No entry here is ever cleared by the passage of time: `clock` only affects
 * what gets stamped into recorded_at/updated_at on write, never whether a
 * lookup here returns blocked. There is no TTL and no half-open probe.
 */
function checkPermanentFailure(provider, model, configFingerprint, opts = {}) {
  const brain = loadBrain(opts);
  if (!brain) return { blocked: false };
  const map = parseMap(brain);
  const entry = map[cacheKey(provider, model)];
  if (!entry) return { blocked: false };
  if (String(entry.config_fingerprint || '') !== String(configFingerprint || '')) return { blocked: false };
  return {
    blocked: true,
    code: entry.code,
    message: entry.message,
    remediation: entry.remediation || null,
  };
}

/**
 * Explicitly clear a block — used on configuration change (model switched,
 * credential changed, catalog re-synced) or an explicit user "I fixed it".
 * There is no other way an entry disappears: no timer ever calls this.
 */
function clearPermanentFailure({ provider, model, reason, brain: brainOpt } = {}) {
  const brain = loadBrain({ brain: brainOpt });
  if (!brain) return false;
  const map = parseMap(brain);
  const key = cacheKey(provider, model);
  if (!map[key]) return false;
  delete map[key];
  writeMap(brain, map);
  return true;
}

/**
 * Derive a configFingerprint from things whose change SHOULD invalidate a
 * block: the provider type, the model id, and the provider row's existing
 * stable `id` (already used throughout this codebase as the
 * provider/credential identity — see provider-health-state.js's
 * `provider_id`, model-catalog.js's `provider_id`, client.js's
 * `getProviderRuntimeConfig`). This NEVER touches the credential secret
 * itself (`row.api_key_encrypted`) — only the row's primary-key `id`, which
 * changes when the user adds/rotates/repoints a credential (a new or
 * different provider row) but is not derived from, and cannot be reversed
 * into, the key material.
 */
function deriveConfigFingerprint(provider, model, opts = {}) {
  const brain = loadBrain(opts);
  let providerRowId = '';
  try {
    const row = brain && typeof brain.getPreferredModelProviderForType === 'function'
      ? brain.getPreferredModelProviderForType(canonicalProvider(provider))
      : null;
    providerRowId = row && row.id ? String(row.id) : '';
  } catch {
    providerRowId = '';
  }
  return `${canonicalProvider(provider)}::${canonicalModel(model)}::${providerRowId || 'default'}`;
}

module.exports = {
  NEGATIVE_CACHE_KV_KEY,
  isPermanentBlockCode,
  recordPermanentFailure,
  checkPermanentFailure,
  clearPermanentFailure,
  deriveConfigFingerprint,
};

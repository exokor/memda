'use strict';

// Shared core for packages/ctm/lib/feature-registry.js and
// packages/agent/lib/feature-registry.js. A registry
// with a lifecycle, not 1,200 scattered `process.env.CTM_*`/`MEMDA_*` reads.
// Zero deps, CommonJS. Built ON TOP of tools/lib-env-flags-core.js — numeric
// tunables delegate to intFlag rather than re-implementing number parsing.
//
// This module is declarative-only: it does not rewrite any call
// site to read through the registry. It is the ledger of record for the
// burn-down inventory; production behavior is unaffected by registering a
// name here (the raw process.env read at the original call site is still
// what actually runs) except for the 7 polarity flips, which are
// separate, hand-authored call-site edits kept in their own files.

const { createEnvFlags } = require('./lib-env-flags-core');

const VALID_STAGES = new Set(['experimental', 'stable', 'ops', 'removed']);
const SNAKE_CASE = /^[a-z][a-z0-9]*(?:_[a-z0-9]+)*$/;

function createFeatureRegistry({ env = process.env, warn = (msg) => process.stderr.write(`${msg}\n`) } = {}) {
  const envFlags = createEnvFlags({ env, warn });
  const registry = new Map(); // id -> normalized spec (canonical or standalone)
  const aliases = new Map(); // alias id -> { canonicalId, env, spec } (a second spelling of a canonical id)
  const byEnvName = new Map(); // env name -> id (last registrant wins for dedupe lookups)
  const warnedRemoved = new Set(); // env names already warned-once for stage:'removed'

  function rawValue(name) {
    const value = env[name];
    return value === undefined || value === null ? undefined : String(value);
  }

  // One setting could once be declared under both brand spellings (the
  // underscored and the run-together prefix), which the export's memda rename
  // maps to a single id; the non-canonical declaration carried
  // `aliasOf: '<canonical id>'`. tools now spells every name once
  // (tests/env-name-collisions.test.js), so its manifests declare no alias, but
  // the core still honours one: an alias's env name is read before the
  // canonical's, so a canonical entry resolves against its own env plus every
  // alias env.
  function aliasEnvNamesFor(canonicalId) {
    const names = [];
    for (const alias of aliases.values()) {
      if (alias.canonicalId === canonicalId) names.push(alias.env);
    }
    return names;
  }

  function envChain(canonicalId, canonicalEnv) {
    return [...aliasEnvNamesFor(canonicalId), canonicalEnv];
  }

  function rawValueFromChain(chain) {
    for (const name of chain) {
      const value = rawValue(name);
      if (value !== undefined) return value;
    }
    return undefined;
  }

  // Follow `aliasOf` links to the registered canonical id, or throw. Deferred to
  // resolution time (not registration) so declaration order does not matter.
  function canonicalIdOf(id, callerName) {
    let current = id;
    const seen = new Set();
    let viaAlias = false;
    while (aliases.has(current)) {
      if (seen.has(current)) throw new Error(`${callerName}(${id}): aliasOf chain is cyclic`);
      seen.add(current);
      current = aliases.get(current).canonicalId;
      viaAlias = true;
    }
    if (!registry.has(current)) {
      // Only call this an alias problem when we actually followed an aliasOf
      // link — a plain unknown id keeps the original error message.
      if (viaAlias) throw new Error(`${callerName}(${id}): aliasOf names an unregistered feature id '${current}'`);
      throw new Error(`${callerName}(${id}): unknown feature id (not registered)`);
    }
    return current;
  }

  function registerFeature(spec) {
    if (!spec || typeof spec !== 'object') throw new Error('registerFeature: spec must be an object');
    const {
      id, env: envName, stage, defaultOn, since, expires = null, owner, doc = '', note = '', tunable = false, sense = 'normal', aliasOf = null,
    } = spec;

    if (!id || typeof id !== 'string') throw new Error('registerFeature: id must be a non-empty string');
    if (!SNAKE_CASE.test(id)) throw new Error(`registerFeature(${id}): id must be snake_case`);
    if (!envName || typeof envName !== 'string') throw new Error(`registerFeature(${id}): env must be a non-empty string`);
    if (!VALID_STAGES.has(stage)) throw new Error(`registerFeature(${id}): stage must be one of experimental|stable|ops|removed`);
    // Every registry entry carries a real `since`
    // date — the ledger of record must be able to say when a flag first
    // existed, which is what makes the reaper's "8 weeks of zero drift"
    // window and the health% staleness derivation meaningful.
    if (!since || typeof since !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(since)) {
      throw new Error(`registerFeature(${id}): since is required (YYYY-MM-DD)`);
    }
    // Every entry also carries an owner — who to ask before reaping it.
    if (!owner || typeof owner !== 'string') {
      throw new Error(`registerFeature(${id}): owner is required (a team/person string)`);
    }
    if (stage === 'experimental' && !expires) {
      throw new Error(`registerFeature(${id}): expires is required (ISO date) when stage === 'experimental'`);
    }
    if (stage === 'ops' && !note) {
      throw new Error(`registerFeature(${id}): note is required (one-line justification) when stage === 'ops'`);
    }
    if (!tunable && typeof defaultOn !== 'boolean') {
      throw new Error(`registerFeature(${id}): defaultOn must be a boolean (unless tunable: true)`);
    }
    if (tunable && typeof spec.default !== 'number') {
      throw new Error(`registerFeature(${id}): tunable entries require a numeric 'default'`);
    }
    if (aliasOf !== null && aliasOf !== undefined && (typeof aliasOf !== 'string' || !SNAKE_CASE.test(aliasOf))) {
      throw new Error(`registerFeature(${id}): aliasOf must be a snake_case feature id`);
    }

    const normalized = {
      id,
      env: envName,
      stage,
      defaultOn: tunable ? undefined : !!defaultOn,
      default: tunable ? spec.default : undefined,
      since,
      expires,
      owner,
      doc,
      note,
      tunable: !!tunable,
      sense,
    };

    // The export's brand rename collapses both spellings of one setting onto a
    // single id, so a non-canonical declaration becomes an alias of itself.
    // Its canonical (same id) is declared by the other spelling's entry, which
    // registers normally — this one is a no-op.
    if (aliasOf && aliasOf === id) return;

    if (aliasOf) {
      const existingAlias = aliases.get(id);
      if (existingAlias) {
        if (existingAlias.canonicalId !== aliasOf || existingAlias.env !== envName) {
          throw new Error(`registerFeature(${id}): conflicting re-register (alias already registered with a different shape)`);
        }
        return;
      }
      if (registry.has(id)) {
        throw new Error(`registerFeature(${id}): conflicting re-register (id already registered as a canonical feature)`);
      }
      aliases.set(id, { canonicalId: aliasOf, env: envName, spec: normalized });
      byEnvName.set(envName, id);
      return;
    }

    const existing = registry.get(id);
    if (existing) {
      const sameShape = existing.env === normalized.env
        && existing.stage === normalized.stage
        && existing.defaultOn === normalized.defaultOn
        && existing.default === normalized.default
        && existing.expires === normalized.expires
        && existing.tunable === normalized.tunable;
      if (!sameShape) {
        throw new Error(`registerFeature(${id}): conflicting re-register (already registered with a different shape)`);
      }
      return;
    }

    registry.set(id, normalized);
    byEnvName.set(envName, id);
  }

  function requireEntry(id, callerName) {
    const canonicalId = canonicalIdOf(id, callerName);
    return registry.get(canonicalId);
  }

  // Every declaration a caller made, as { id, env, entry } where `entry` is the
  // resolved canonical spec. Alias declarations share their canonical's spec
  // (stage/defaultOn/default/expires) but keep their own id/env, so the
  // per-env-name ledgers (listFeatures, coverage lint, drift/health) still see
  // each spelling that exists in tools.
  function declaredViews() {
    const views = [];
    for (const entry of registry.values()) views.push({ id: entry.id, env: entry.env, entry });
    for (const [aliasId, alias] of aliases) {
      views.push({ id: aliasId, env: alias.env, entry: requireEntry(aliasId, 'declaredViews') });
    }
    return views;
  }

  // Resolution:
  //  - stable/ops, defaultOn:true  -> env !== '0'  (default-ON in source)
  //  - stable/ops, defaultOn:false -> env === '1'  (default-OFF; e.g. an
  //    inverted-polarity ops kill-switch registered with sense:'inverted')
  //  - experimental                -> env === '1' (always default-OFF; must
  //    carry `expires`, enforced at registration)
  //  - removed                     -> always the burned-in defaultOn value;
  //    warns once via stderr if the env var is still set
  function resolveBoolean(entry) {
    const chain = envChain(entry.id, entry.env);
    if (entry.stage === 'removed') {
      const raw = rawValueFromChain(chain);
      if (raw !== undefined && !warnedRemoved.has(entry.env)) {
        warnedRemoved.add(entry.env);
        warn(`[feature-registry] ${entry.env} is set but feature '${entry.id}' is stage:'removed' (burned-in value: ${entry.defaultOn}); the env var has no effect`);
      }
      return entry.defaultOn;
    }
    const raw = rawValueFromChain(chain);
    if (entry.stage === 'experimental') {
      return raw === '1';
    }
    // stable | ops
    return entry.defaultOn ? raw !== '0' : raw === '1';
  }

  function feature(id) {
    const entry = requireEntry(id, 'feature');
    if (entry.tunable) throw new Error(`feature(${id}): entry is a tunable; use featureValue(id, def) instead`);
    return resolveBoolean(entry);
  }

  function featureValue(id, def) {
    const entry = requireEntry(id, 'featureValue');
    if (!entry.tunable) throw new Error(`featureValue(${id}): entry is not a tunable; use feature(id) instead`);
    const fallback = def !== undefined ? def : entry.default;
    // First set spelling wins: alias env names first, then the canonical's own.
    for (const name of envChain(entry.id, entry.env)) {
      const raw = rawValue(name);
      if (raw !== undefined && raw.trim() !== '') return envFlags.intFlag(name, fallback);
    }
    return fallback;
  }

  function featureSource(id) {
    const entry = requireEntry(id, 'featureSource');
    if (entry.stage === 'removed') return 'removed-noop';
    const raw = rawValueFromChain(envChain(entry.id, entry.env));
    return raw === undefined ? 'default' : 'env';
  }

  function listFeatures({ stage } = {}) {
    const rows = [];
    for (const { id: rowId, env: rowEnv, entry } of declaredViews()) {
      if (stage && entry.stage !== stage) continue;
      const effective = entry.tunable ? featureValue(entry.id) : resolveBoolean(entry);
      rows.push({
        id: rowId,
        env: rowEnv,
        stage: entry.stage,
        tunable: entry.tunable,
        defaultOn: entry.defaultOn,
        default: entry.default,
        effective,
        source: featureSource(entry.id),
        since: entry.since,
        expires: entry.expires,
        owner: entry.owner,
        doc: entry.doc,
        note: entry.note,
        sense: entry.sense,
      });
    }
    return rows.sort((a, b) => a.id.localeCompare(b.id));
  }

  function expiredExperimentalEntries({ now = new Date() } = {}) {
    const nowMs = now.getTime();
    const expired = [];
    for (const { id, entry } of declaredViews()) {
      if (entry.stage !== 'experimental' || !entry.expires) continue;
      const expiresMs = Date.parse(entry.expires);
      if (Number.isFinite(expiresMs) && expiresMs < nowMs) expired.push(id);
    }
    return expired.sort();
  }

  // potentiallyStale = stage !== 'removed' && expires < today.
  // Entries without an `expires` (the common case for stable/ops flags) are
  // never potentially-stale by this metric — only a flag that was actually
  // given an expiry (an experimental flag, or a stable one the reaper /
  // a human flagged with one) can lapse.
  function potentiallyStaleEntries({ now = new Date() } = {}) {
    const nowMs = now.getTime();
    const stale = [];
    for (const { id, entry } of declaredViews()) {
      if (entry.stage === 'removed' || !entry.expires) continue;
      const expiresMs = Date.parse(entry.expires);
      if (Number.isFinite(expiresMs) && expiresMs < nowMs) stale.push(id);
    }
    return stale.sort();
  }

  // health% = (entries - potentiallyStale) / entries, expressed 0..100.
  // An empty registry is defined as 100% healthy (nothing to be unhealthy
  // about) rather than dividing by zero.
  function healthPercent({ now = new Date() } = {}) {
    const total = declaredViews().length;
    if (total === 0) return 100;
    const stale = potentiallyStaleEntries({ now }).length;
    return ((total - stale) / total) * 100;
  }

  // drift = a non-removed flag's resolved effective value diverges from
  // its declared default. `reporter` is any object exposing `count(name,
  // fields)` — callers wire this to diagnostics_channel and each project's
  // diag sink (see lib/kernel/diag-log.js / memda's diag sink). Returns the
  // list of drifted entries for callers that also want a synchronous result
  // (e.g. tests, tools/flag-reaper.js's "no drift" check) without depending on
  // the channel being subscribed.
  function driftEntries() {
    const drifted = [];
    for (const { id, env: rowEnv, entry } of declaredViews()) {
      if (entry.stage === 'removed') continue;
      const effective = entry.tunable ? featureValue(entry.id) : resolveBoolean(entry);
      const expected = entry.tunable ? entry.default : entry.defaultOn;
      if (effective !== expected) {
        drifted.push({ id, env: rowEnv, stage: entry.stage, value: effective, defaultValue: expected });
      }
    }
    return drifted.sort((a, b) => a.id.localeCompare(b.id));
  }

  function emitDrift(reporter) {
    const drifted = driftEntries();
    if (!reporter || typeof reporter.count !== 'function') return drifted;
    for (const d of drifted) {
      reporter.count('feature.drift', { env: d.env, value: d.value });
    }
    return drifted;
  }

  return {
    registerFeature,
    feature,
    featureValue,
    featureSource,
    listFeatures,
    expiredExperimentalEntries,
    potentiallyStaleEntries,
    healthPercent,
    driftEntries,
    emitDrift,
    // exposed for tests / diagnostics only — not part of the sanctioned read path
    _envFlags: envFlags,
  };
}

// Process-wide singleton so every require() of a project's
// lib/feature-registry.js shares one registry (each project's
// lib/feature-manifest.js registers into this singleton as a side effect of
// being required; duplicate-id conflict detection only works if callers land
// in the same instance).
const singleton = createFeatureRegistry();

module.exports = { createFeatureRegistry, ...singleton };

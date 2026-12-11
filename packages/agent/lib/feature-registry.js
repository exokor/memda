'use strict';

// Thin re-export of the shared feature-registry core (tools/lib-feature-registry-core.js
// is shared by both memda and CTM — see
// packages/ctm/lib/feature-registry.js for the sibling copy).
//
// Requiring this file also loads ./feature-manifest.js, whose sole job is to
// call registerFeature() for every declared memda feature as a
// require()-time side effect. That keeps "where is a flag declared"
// answerable by reading one data file instead of grepping the codebase.
const { FEATURES, OWNER_OVERLAY_PRESENT } = require('./feature-manifest');
const core = require('../../../tools/lib-feature-registry-core');
const { driftReporter, getDriftRecords, CHANNEL_NAME: DRIFT_CHANNEL_NAME } = require('../../../tools/lib-feature-drift-sink');

// The env variable NAME of a flag is the flag's own declaration —
// the `env` field the registry resolves the value against — never a literal
// re-stated at the read site. A read site that spells the name itself is a
// second source of truth: the registry reads the declaration while the call site
// reads its own copy, and the two only agree as long as every build transform
// (the export's MEMDA_* ⇄ MEMDA_* brand rename, the manifest regeneration)
// treats them identically. Reading the name from here makes the call site
// structurally unable to drift from the registry, in this build and in the
// renamed one. Exactly one spelling — no alias/legacy fallback.
const ENV_NAME_BY_ID = new Map(FEATURES.map((spec) => [spec.id, spec.env]));
function featureEnvName(id) {
  const name = ENV_NAME_BY_ID.get(id);
  if (typeof name !== 'string' || name.length === 0) {
    throw new Error(`featureEnvName(${id}): unknown feature id (not registered)`);
  }
  return name;
}

// Publish drift onto the shared diagnostics_channel sink — call
// this from a periodic tick (or on demand) rather than on every read, since
// a flag's effective value doesn't change between reads of the same process
// env. Returns the list of drifted entries emitted this call.
function emitDrift() {
  return core.emitDrift(driftReporter);
}

// Which build profile this is, as a fact the registry already
// knows — true when this build's flag-default overlay
// (<config dir>/overlays/<layer>/feature-defaults.json, read through
// packages/shared/overlays.js) was loaded, false when the core declarations stand (the
// oss export). Read sites (telemetry.js, the setup page) report it instead of
// re-deriving it from the filesystem.
module.exports = { ...core, featureEnvName, emitDrift, getDriftRecords, DRIFT_CHANNEL_NAME, OWNER_OVERLAY_PRESENT: OWNER_OVERLAY_PRESENT === true };

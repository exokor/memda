'use strict';

// An HONEST flag-registry health metric.
//
// tools/lib-feature-registry-core.js's own healthPercent() (wired into the live
// flag-registry-lint.js gate, lint/feature-health-baseline.json) answers "of the
// registry's declared entries, how many have NOT lapsed their `expires` date" — a
// real, legitimate, unrelated ratchet that reports 100% today because nothing has
// expired. It does NOT answer "is the registry actually being read from" — and
// An earlier census found it is not: `lib/feature-manifest.js` declares ~1,172
// flags via registerFeature as a require-time side effect (declarative
// only), but zero production call sites (outside tests) call the registry's own
// `.feature()`/`.featureValue()` accessors to READ a flag's value. Every one of
// those 1,172 flags is still read via a raw `process.env.X` at its original call
// site — the registry is a ledger, not a seam anyone actually goes through.
//
// This module computes a DIFFERENT, honest number: of every distinct flag name
// tools/flag-lint.js's own baseline (lint/flag-read-baseline.json) has found being
// read raw somewhere in production source, how many are ALSO named in
// lib/server-config.js's RAW_ENV_NAMES list (server-config.js is the one real,
// working seam in this codebase — its per-name live getters and generic .get(name)
// accessor genuinely mediate a read through an overridable, interceptable store;
// see lib/server-config.js's own header comment). A name appearing in both sets
// means: this flag CAN be read through the seam, and — since flag-lint's baseline
// still lists it as a raw-read site too — is a live, contended flag rather than a
// name that only ever appears in server-config.js's own declaration.
//
// This is deliberately NOT wired into any lint gate yet (the plan is
// "no wiring yet" — that is later burn-down work). It exists so the
// number is honest and ratcheted-up-only from here, instead of reporting 100%
// over a registry with 0 consumers.

// rawBaselineFiles: the `files` object from lint/flag-read-baseline.json
//   ({ [relFile]: [envName, ...] }).
// seamNames: the list of names lib/server-config.js declares it can mediate
//   (server-config's exported RAW_ENV_NAMES, plus its administrative named
//   exports like PORT/HOST/MEMDA_PORT that predate RAW_ENV_NAMES but are the
//   same kind of mediated read).
function computeSeamHealthPercent({ rawBaselineFiles, seamNames }) {
  if (!rawBaselineFiles || typeof rawBaselineFiles !== 'object') {
    throw new Error('computeSeamHealthPercent: rawBaselineFiles must be an object');
  }
  if (!Array.isArray(seamNames)) {
    throw new Error('computeSeamHealthPercent: seamNames must be an array');
  }
  const rawNames = new Set();
  for (const names of Object.values(rawBaselineFiles)) {
    for (const name of names) rawNames.add(name);
  }
  const seamNameSet = new Set(seamNames);
  const mediated = [...rawNames].filter((name) => seamNameSet.has(name)).sort();
  const totalRawNames = rawNames.size;
  const healthPercent = totalRawNames === 0 ? 0 : (mediated.length / totalRawNames) * 100;
  return {
    totalRawNames,
    seamMediatedNames: mediated,
    seamMediatedCount: mediated.length,
    healthPercent,
  };
}

// Administrative names lib/server-config.js exported before RAW_ENV_NAMES
// existed — same kind of seam-mediated read (a getter on the exportsObj
// rather than raw process.env), so counted the same way.
const SERVER_CONFIG_ADMIN_NAMES = ['CTM_PORT', 'MEMDA_PORT', 'CTM_HOST'];

function loadSeamNames(serverConfigPath) {
  // eslint-disable-next-line global-require, import/no-dynamic-require -- config path is caller-supplied, same convention as tools/flag-registry-lint.js's featureRegistryRequire
  const serverConfig = require(serverConfigPath);
  const rawEnvNames = Array.isArray(serverConfig.RAW_ENV_NAMES) ? serverConfig.RAW_ENV_NAMES : [];
  return [...new Set([...rawEnvNames, ...SERVER_CONFIG_ADMIN_NAMES])];
}

module.exports = { computeSeamHealthPercent, loadSeamNames, SERVER_CONFIG_ADMIN_NAMES };

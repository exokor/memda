'use strict';

// The one call the migrator's transform-files step makes for the two TARGET-side repairs that
// must run after verify-dbs has proved the copy (and, for the history fingerprints, after the file step
// has put the copied history in place):
//
//   1. the provider-key FILE and the sealed provider credentials (provider-keys.js);
//   2. the two brand-spelled history hashes of the CTM database (history-fingerprints.js).
//
// Both are the same kind of thing: a cell or a file the migration copies VERBATIM, whose value the
// legacy build computed with a brand-spelled label the new build no longer uses. Both run on the target
// copy only, are count-reporting and idempotent. Keeping the pair behind one entry point is what keeps
// index.js's own-line and file-size budgets intact (its step calls this one function).
//
// The provider-key half runs FIRST, exactly as it did on its own: a refusal it raises (a key that does
// not carry, a re-seal that fails) must still stop the run before anything else is touched.
//
// Requires only node: builtins, ../brand.js and siblings (files-manifest.js's published-alone rule).

const { LEGACY, CURRENT } = require('../brand');
const { applyProviderKeys } = require('./provider-keys');
const { repairHistoryFingerprints } = require('./history-fingerprints');

/**
 * Run both target-side repairs and return what each one counted.
 *
 * @param {{ plan?: object|null, targetDataDir: string, brainFile?: string|null, brand?: object,
 *   fs?: object, dbPaths?: string[], fromHome?: string|null, toHome?: string|null,
 *   pathAliases?: object[], homedir?: string, dryRun?: boolean }} o
 *   `plan` is provider-keys.js's plan (its `key` is null when the legacy home has no key file);
 *   `dbPaths` are the TARGET database files the fingerprint repair examines.
 * @returns {{ providerKeys: object, historyFingerprints: object }}
 */
function applyTargetRepairs({
  plan = null, targetDataDir, brainFile = null, brand = { legacy: LEGACY, current: CURRENT }, fs: fsImpl = undefined,
  dbPaths = [], fromHome = null, toHome = null, pathAliases = [], homedir = undefined, dryRun = false,
} = {}) {
  const providerKeys = applyProviderKeys({ plan, targetDataDir, brainFile, brand, fs: fsImpl });
  const historyFingerprints = repairHistoryFingerprints({
    dbPaths, fromHome, toHome, pathAliases, brand, dryRun, fs: fsImpl, homedir,
  });
  return { providerKeys, historyFingerprints };
}

module.exports = { applyTargetRepairs };

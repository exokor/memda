'use strict';

/*
 * Part of the CTM main-loop / DB-lock "once-for-all" fix:
 * capacity-isolated write domains, a table→domain map, the cheap-migration
 * insight (firehose stays task-manager.db in place; only core/telemetry are
 * extracted).
 *
 * Pure path resolution: given a write-domain (core / firehose / telemetry)
 * and the CURRENT single physical DB path, resolve which FILE that domain's
 * reads/writes should target. Nothing here opens a handle, creates a schema,
 * or moves data — see lib/domain-schema-init.js (synthetic/test-only DDL) and
 * lib/domain-writer-router.js (per-domain owner-worker client resolution).
 *
 * INERT BY DEFAULT: CTM_DB_DOMAIN_SPLIT unset/off => every domain resolves to
 * the SAME single file (today's task-manager.db) — nothing physically splits,
 * and every caller of resolveDomainDbPath()/resolveAllDomainDbPaths() gets
 * back the exact path it would have used before this module existed.
 *
 * ON => core/telemetry resolve to new sibling files in the SAME directory as
 * the base path; firehose resolves to the base path unchanged (the
 * firehose domain physically STAYS task-manager.db — it carries ~all the
 * bytes, so it never moves; only core/telemetry are ever extracted).
 *
 * FLIP-AWARENESS (lib/domain-split-migration.js):
 * resolveDomainDbPath() takes an OPTIONAL `flipped` option. Its default
 * (`undefined` — simply omitted) preserves the ORIGINAL behavior byte for
 * byte: splitEnabled alone routes core/telemetry to their new sibling file,
 * full stop — this is what lib/domain-writer-router.js (the owner-worker LANE
 * selector, a distinct concern from "which file is authoritative right now")
 * still relies on, unchanged. Only a caller that explicitly knows about and
 * cares about flip state passes `flipped: false` (during the copy window,
 * before that domain's data has been verified+renamed+flagged) to force the
 * SAFE pre-flip answer — the base file, which is still authoritative — or
 * `flipped: true` to force the new-file answer once it truly is. db.js's
 * getDomainDb() is the one production call site that does this today.
 */

const path = require('node:path');
const { DOMAINS, domainForTable, isKnownTable } = require('./db-domains');
const { registerFlag, boolFlag } = require('./env-flags');

registerFlag('CTM_DB_DOMAIN_SPLIT', {
  kind: 'bool',
  default: true,
  desc: 'Opt-out kill switch for the core/telemetry DB domain split. Default-ON.',
  expires: null,
});

const CORE_DB_FILENAME = 'core.db';
const TELEMETRY_DB_FILENAME = 'telemetry.db';

// Read dynamically (not cached at module load) so tests can flip
// process.env.CTM_DB_DOMAIN_SPLIT within a single process between assertions
// without needing a subprocess per case — every resolver below accepts an
// explicit `splitEnabled` override too, for callers that already know it.
//
// DEFAULT-ON. The env var is an opt-OUT kill switch only, matching every other flag in this
// subsystem (CTM_DB_DOMAIN_SPLIT_RECLAIM, CTM_DB_DOMAIN_SPLIT_AUTOFLIP). Previously `=== '1'`,
// a rarely-set opt-in, which left the whole enroll -> copy -> verify
// -> flip -> reclaim migration unreachable for every `npx create-memda` install.
//
// "Enabled" means "this install participates in the split", NOT "reads go to a sibling file".
// Which file is AUTHORITATIVE stays flip-aware and per-domain (db.js getDomainDb() ->
// _isDomainFlippedInSettings), so turning this on moves no read until that domain has actually
// been copied, verified and flipped. Setting '0' after a flip cannot un-flip it — db.js's
// _promoteDomainSplitEnvFromDbState() overrides it at boot, because the tables physically are
// not in the base file. The way back is `bin/run-domain-split-migration.js --rollback-flip`.
//
// Gated on evidence, not intent: flipped only after the full suite under CTM_DB_DOMAIN_SPLIT=1
// showed no reproducible failure absent from the split-off baseline.
function isDomainSplitEnabled(env = process.env) {
  // No production or test call site passes a custom `env` — the parameter
  // exists as defensive scaffolding. Route the real (process.env) path
  // through the canonical registry parser; preserve the exact prior
  // `!== '0'` semantics verbatim for the never-exercised custom-env branch.
  if (env === process.env) return boolFlag('CTM_DB_DOMAIN_SPLIT', true);
  return env.CTM_DB_DOMAIN_SPLIT !== '0';
}

function _assertKnownDomain(domain) {
  if (!DOMAINS.includes(domain)) {
    throw new Error(`domain-db-paths: unknown domain "${domain}" (expected one of ${DOMAINS.join(', ')})`);
  }
}

// Resolve the physical file path a given domain's reads/writes should target.
// `baseDbPath` is the CURRENT single physical path (db.getDbPath() today).
function resolveDomainDbPath(domain, baseDbPath, { splitEnabled = isDomainSplitEnabled(), flipped } = {}) {
  _assertKnownDomain(domain);
  const base = String(baseDbPath || '').trim();
  if (!base) throw new Error('domain-db-paths: baseDbPath is required');
  if (!splitEnabled) return base;
  if (domain === 'firehose') return base;
  // Flip-awareness: `flipped === false` is the only value that changes the
  // answer from the original behavior — see the module doc above. Any
  // other value (including the default `undefined`, and `true`) keeps
  // routing core/telemetry to their new sibling file.
  if (flipped === false) return base;
  const dir = path.dirname(base);
  return domain === 'core' ? path.join(dir, CORE_DB_FILENAME) : path.join(dir, TELEMETRY_DB_FILENAME);
}

// All three domains' resolved paths at once — convenience for boot/test code
// that wants the full map ({core, firehose, telemetry}).
function resolveAllDomainDbPaths(baseDbPath, opts = {}) {
  const out = {};
  for (const domain of DOMAINS) out[domain] = resolveDomainDbPath(domain, baseDbPath, opts);
  return out;
}

// Resolve straight from a table name (looks up its domain via db-domains.js,
// then resolves that domain's path). Throws on an unclassified table — same
// fail-loud posture as db-domains.js's domainForTable().
function resolveTableDbPath(tableName, baseDbPath, opts = {}) {
  if (!isKnownTable(tableName)) {
    throw new Error(`domain-db-paths: no domain classification for table "${tableName}"`);
  }
  return resolveDomainDbPath(domainForTable(tableName), baseDbPath, opts);
}

module.exports = {
  CORE_DB_FILENAME,
  TELEMETRY_DB_FILENAME,
  isDomainSplitEnabled,
  resolveDomainDbPath,
  resolveAllDomainDbPaths,
  resolveTableDbPath,
};

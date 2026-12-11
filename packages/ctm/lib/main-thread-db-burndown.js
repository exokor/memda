'use strict';

/*
 * lib/main-thread-db-burndown.js — part of the CTM main-loop /
 * DB-lock "once-for-all" fix. The exemption ledger becomes the finite
 * work-list, and the census emits the precise remaining main-thread sync sites
 * as a burndown count.
 *
 * WHAT THIS IS: a read-only reuse of bin/main-thread-lint.js's existing static
 * scanner (same regexes, same target-file selection — required, not
 * reimplemented, so the two numbers can never drift apart), narrowed to just
 * the DB-specific 'main-db-statement' kind (getDb().prepare(...) call sites —
 * the literal main-thread synchronous DB call sites this file's name promises)
 * and reported as ONE precise count: how many distinct such sites remain,
 * cross-referenced against the exemption ledger (lib/main-thread-lint-
 * exemptions.json) that already tracks them "for burn-down".
 *
 * "Distinct" matters: the ledger keys on (file, kind, matched token,
 * normalized line text), so the SAME source line occurring verbatim at
 * multiple call sites within a file collapses to one ledger entry. This
 * module counts the same way, so its number always matches what you would
 * need to remove from the ledger to drive it toward the exit criterion
 * ("Exemption count == 0").
 *
 * WHAT THIS IS NOT: this performs no runtime instrumentation and wraps no
 * live DB handle — it is pure static source-text scanning (fs.readFileSync +
 * regex over the checked-out .js files), the same operation
 * bin/main-thread-lint.js already performs safely in CI on every PR. It adds
 * zero cost to the primary hot path because nothing on the hot path calls it.
 *
 * DEV/CI-ONLY GUARD: per the project's census convention (lib/main-db-
 * census.js, lib/sync-io-census.js: "if (!process.env.DEV_CTM_PORT) return"),
 * the PRINTING entry point below refuses to run unless DEV_CTM_PORT is set —
 * even though the underlying scan touches no live process, this keeps every
 * census/lint entry point in the codebase governed by the same one rule, so
 * nobody has to remember an exception for "this one's actually safe". The
 * pure computation function (computeBurndown) is intentionally NOT gated:
 * it is what tests call, and it never touches a live database or process.
 */

const DB_SITE_KIND = 'main-db-statement';

function _lint() {
  // Lazily required so a bad/missing bin/main-thread-lint.js never breaks
  // `require('./lib/main-thread-db-burndown')` itself (require-safe, like the DAL).
  return require('../bin/main-thread-lint');
}

// Returns { total, ledgered, unledgered, staleLedgerEntries, sites }.
//   total     — distinct remaining main-thread sync DB call sites in the tree today.
//   ledgered  — of those, how many are covered by an exemption (i.e. tracked, not new).
//   unledgered— of those, how many are NOT covered (would fail `npm run lint`; should be 0
//               in a clean tree — a positive number here means a new, un-reviewed
//               main-thread DB site was added).
//   staleLedgerEntries — ledger entries for this kind that no longer match any live site
//               (already burned down but not yet pruned from the ledger — good news).
//   sites     — the distinct site keys themselves, for a caller that wants detail.
function computeBurndown() {
  const lint = _lint();
  const allSites = lint.scan();
  const dbSites = allSites.filter((site) => site.kind === DB_SITE_KIND);
  const distinctKeys = new Set(dbSites.map((site) => site.key));

  const { exemptions } = lint.readExemptions();
  const dbExemptionKeys = new Set(
    [...exemptions.keys()].filter((key) => key.split('\t')[1] === DB_SITE_KIND),
  );

  let ledgered = 0;
  let unledgered = 0;
  for (const key of distinctKeys) {
    if (dbExemptionKeys.has(key)) ledgered += 1;
    else unledgered += 1;
  }
  const staleLedgerEntries = [...dbExemptionKeys].filter((key) => !distinctKeys.has(key)).length;

  return {
    total: distinctKeys.size,
    ledgered,
    unledgered,
    staleLedgerEntries,
    sites: [...distinctKeys].sort(),
  };
}

function formatBurndownLine(result = computeBurndown()) {
  return `[main-thread-db-burndown] remaining main-thread sync DB call sites: ${result.total}`
    + ` (ledgered=${result.ledgered} unledgered=${result.unledgered}`
    + ` staleLedgerEntries=${result.staleLedgerEntries})`;
}

// The gated, printing entry point — the "dev/CI diagnostic". Refuses
// to run outside a /ctm-dev instance, per the project's hard census-guard convention.
function printBurndown() {
  if (!process.env.DEV_CTM_PORT) {
    console.log(
      '[main-thread-db-burndown] refusing to run: DEV_CTM_PORT is not set '
      + '(this is a dev/CI-only diagnostic; see lib/main-thread-db-burndown.js).',
    );
    return null;
  }
  const result = computeBurndown();
  console.log(formatBurndownLine(result));
  return result;
}

if (require.main === module) {
  printBurndown();
}

module.exports = { computeBurndown, formatBurndownLine, printBurndown, DB_SITE_KIND };

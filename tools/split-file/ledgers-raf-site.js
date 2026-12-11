'use strict';

// The ledger pass's rows of packages/ctm/lint/raf-site-baseline.json that named a rAF site the split moved are
// recomputed over the emitted files with the raf-site lint's own scanner. Lives beside ledgers.js so that
// file stays under the repo-wide 1,500-line cap it enforces; ledgers.js registers applyRafSiteBaseline in
// its HANDLERS list exactly as before.

const CTM = 'packages/ctm';

const RAF_BASELINE = `${CTM}/lint/raf-site-baseline.json`;

// The raf-site scanner, loaded through STATIC specifiers (this tool's own checkout). Ledgers runs
// from the tree under test -- the real one, or verify's materialised copy of it -- and a fixture
// tree carries only the ledgers, not the project's tools/, so the modules always come from here.
function rafSiteScanner() {
  return {
    firstPartySiteRows: require('../../packages/ctm/bin/raf-site-lint.js').firstPartySiteRows,
    censusRequestAnimationFrameSites:
      require('../../packages/ctm/bin/lib/raf-census.js').censusRequestAnimationFrameSites,
  };
}

// Rows of `lint/raf-site-baseline.json` whose `file` is the split entry name a rAF site that the
// split moved. Recompute `(file, fn, ordinal)` over the emitted files with the lint's OWN scanner
// (packages/ctm/bin/raf-site-lint.js's exported firstPartySiteRows over
// tools/lib/raf-census.js's census), then replace exactly those rows, carrying each old row's
// reason/field/note over to the recomputed site with the same enclosing frame.
function applyRafSiteBaseline(context) {
  const parsed = context.readJson(RAF_BASELINE);
  if (!parsed || !parsed.value || !Array.isArray(parsed.value.sites)) return;
  // The baseline's rows are repo-root-relative POSIX paths (the census's `file`), not project-relative.
  const owned = parsed.value.sites.filter((row) => row && row.file === context.entry);
  if (!owned.length) return;

  let firstPartySiteRows;
  let censusRequestAnimationFrameSites;
  try {
    ({ firstPartySiteRows, censusRequestAnimationFrameSites } = rafSiteScanner());
  } catch (error) {
    context.manual.push(`L-4 ${RAF_BASELINE}: cannot load the raf-site scanner: ${error.message}`);
    return;
  }
  let rows;
  try {
    const emitted = new Set(context.files);
    rows = firstPartySiteRows(censusRequestAnimationFrameSites(context.writeRoot))
      .filter((site) => emitted.has(site.file) || site.file === context.entry);
  } catch (error) {
    context.manual.push(`L-4 ${RAF_BASELINE}: census failed: ${error.message}`);
    return;
  }
  if (!rows.length) {
    context.manual.push(`L-4 ${RAF_BASELINE}: ${owned.length} row(s) name ${entryRel} but the emitted tree holds no first-party rAF site`);
    return;
  }

  // The split moves a site, it does not re-justify one: hand each recomputed site the reason/note of
  // the old row with the same enclosing frame, in ordinal order, then of any still-unclaimed row.
  const carried = owned.map((row) => ({ row, used: false }));
  const claim = (site) => {
    const same = carried.find((item) => !item.used && item.row.fn === site.fn);
    const picked = same || carried.find((item) => !item.used);
    if (picked) picked.used = true;
    return picked ? picked.row : null;
  };
  const next = [];
  for (const site of rows) {
    const source = claim(site);
    if (!source) {
      context.manual.push(`L-4 ${RAF_BASELINE}: no reason to carry for ${site.file} ${site.fn}#${site.ordinal}; ledger left unchanged`);
      return;
    }
    next.push({
      file: site.file,
      fn: site.fn,
      ordinal: site.ordinal,
      reason: source.reason,
      ...(source.field === undefined ? {} : { field: source.field }),
      note: source.note,
    });
  }
  const untouched = parsed.value.sites.filter((row) => !owned.includes(row));
  parsed.value.sites = [...untouched, ...next]
    .sort((a, b) => String(a?.file).localeCompare(String(b?.file)) || String(a?.fn).localeCompare(String(b?.fn)) || (a?.ordinal - b?.ordinal));
  context.writeJson(
    RAF_BASELINE,
    parsed.value,
    parsed.raw,
    `L-4 recompute ${next.length} raf-site row(s) over the emitted files`,
  );
}

module.exports = { applyRafSiteBaseline };

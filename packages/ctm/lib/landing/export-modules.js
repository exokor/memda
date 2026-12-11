'use strict';
// THE ONE PLACE `packages/ctm/lib` reaches the (optional) OSS export tooling.
//
// WHY THIS FILE EXISTS. The export-layout route writes a red to the per-destination ledger and reads
// both the destination path and the ledger layout from the export's OWN modules, never from a second
// table spelled here. Two of this package's shipped modules need them — `auto-quarantine.js`
// (`destQuarantine`/`exportMods`) and `queue-owned-policy.js` (`destLedgerRel`) — so the loads live
// HERE, once, and both import this module. `quarantine-reconcile.js` adds the last: it reconciles a
// destination ledger ROW against its tools identity, which is the export's own routing INVERSE
// (`carriedReds` below).
//
// WHY THE LOADS ARE LAZY. `packages/ctm/lib` ships inside the packed create-memda payload; the
// export tooling does NOT, and must not be added to it. A load-time `require` of a module the payload
// lacks fails the public runtime closure guard at `npm pack`, which is what the earlier literal loads
// did:
//
//   [create-memda] public runtime closure refused: packages/ctm/lib/landing/auto-quarantine.js:80:
//   relative load ../../../../tools/export/lib/dest-quarantine does not resolve to a contained payload file
//
// So each module is reached ON FIRST USE and a `MODULE_NOT_FOUND` returns `null`, the idiom
// `lib/landing/gate.js#loadQuarantineLib`, `lib/landing/warm.js` and `auto-quarantine.js#repoLayout`
// already follow. Every caller reads `null` as "this runtime has no export tooling" and keeps the
// behaviour it had before the export-layout route: the tools-ledger route. That is correct, not a
// silent degradation — a runtime snapshot without the repo-root bin directory never runs the
// export-layout phase at all, so it can hold no export-layout red.
//
// WHY A LITERAL SPECIFIER, NOT A COMPUTED PATH. A computed load (e.g.
// `require(binScript('export/lib/transform.js', __dirname))`, the shape
// `lib/memda-supervisor.js` uses for the SHIPPED `tools/deps-doctor.js`) is admitted by the closure
// guard ONLY through a reviewed `dynamicSites` record, and every classification such a record may
// carry either requires its targets to be PRESENT in the payload or names an installed package /
// plugin input boundary this is not. There is therefore no honest classification for a computed load
// of a module that is deliberately absent from the payload, and the guard refuses it:
//
//   [public-runtime-closure] REFUSED: <bundled-targets>: declared bundled target
//   tools/export/lib/dest-quarantine.js is missing from the payload
//
// The LITERAL form below is admitted instead by the reviewed `optional_absent_owner_overlay` rows
// this file's loads are declared under in the installer's runtime-closure policy — the same
// disposition `tools/lib-repo-layout` and `tools/quarantine-lib` carry for this very directory.
//
// WHY EVERY LOAD CARRIES `// export: optional`. Each load is a CROSS-DESTINATION require the
// isolation ratchet counts as an error unless the AST scan sees both an ancestor `try { ... }` block
// (it does — each load is the first statement of one) and the `// export: optional` marker on the
// call's line. The marker records what the code already does: the caller degrades to the
// tools-ledger behaviour when the module is absent, so the edge is reported, never failed.

// A developer-module load that is absent in a runtime snapshot. `null` means "the export tooling is
// not in this runtime", never "the map is empty": the caller keeps its tools-ledger route.
function destQuarantine() {
  try {
    return require('../../../../tools/export/lib/dest-quarantine'); // export: optional
  } catch (error) {
    /* HANDLE: MODULE_NOT_FOUND in a runtime snapshot without the repo-root bin/ — there is no
       destination ledger, so no red can be routed to one */
    if (error && error.code === 'MODULE_NOT_FOUND') return null;
    throw error; // RETHROW: a module that IS present but throws while loading is a real failure
  }
}

// The two modules the tools -> destination path map needs (`makeTransform(dest).mapPath(file)`,
// `loadRouting().destinations[dest]`), or `null` when either is absent: half a path map is not a
// map, so a partial answer is reported as "absent" rather than used.
function exportMods() {
  try {
    return {
      transform: require('../../../../tools/export/lib/transform'), // export: optional
      routing: require('../../../../tools/export/lib/routing'), // export: optional
    };
  } catch (error) {
    /* HANDLE: MODULE_NOT_FOUND in a runtime snapshot without the repo-root bin/ — there is no
       tools->destination map, so an export-layout red falls back to the tools-ledger route */
    if (error && error.code === 'MODULE_NOT_FOUND') return null;
    throw error; // RETHROW: a module that IS present but throws while loading is a real failure
  }
}

// The export's DESTINATION path -> TOOLS path map, and the policy table it inverts. It is the
// SAME map the export's destination-quarantine committer opens its fix requests with
// (`CR.buildToolsLocator(routing, dest, { toolsRepo: repo })`), so a destination row and a round row
// resolve to one tools identity and never a second, hand-spelled one.
//
// The locator needs BOTH the map function and the routing table, so the two are loaded together and a
// `null` is returned when EITHER is absent: half a map is not a map, and a caller that got half of one
// would silently reconcile nothing — the caller reads `null` as "this runtime has no export tooling"
// and skips the destination ledgers entirely, keeping the tools-ledger behaviour it had before.
function carriedReds() {
  try {
    return {
      carriedReds: require('../../../../tools/export/carried-reds'), // export: optional
      routing: require('../../../../tools/export/lib/routing'), // export: optional
    };
  } catch (error) {
    /* HANDLE: MODULE_NOT_FOUND in a runtime snapshot without the repo-root bin/ — there is no
       destination->tools map, so no destination row can name a tools identity (the caller skips the
       destination ledgers rather than writing a fix request with a path no tools checkout has) */
    if (error && error.code === 'MODULE_NOT_FOUND') return null;
    throw error; // RETHROW: a module that IS present but throws while loading is a real failure
  }
}

module.exports = { destQuarantine, exportMods, carriedReds };

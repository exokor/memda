'use strict';

const path = require('node:path');

// The
// focused-test SELECTION for tools/fast-precommit.js, its own module so the runner's execution and
// budgeting code and its selection code each stay inside the file-size budget, and so the selection
// rules are unit-testable on their own (tests/fast-precommit-pin-rank.test.js).
//
// Pure: no fs, no git, no spawning, no clock. `plan` is whatever tools/test-plan.js#buildPlan returned
// and `inventory` is the tree's test-file inventory (tools/test-plan.js#inventory). One budget bounds the
// result, `fileBudget` files (the caller's 30 by default); tools/fast-precommit.js bounds the WALL
// separately.
//
// WHY the selection is not just "the changed test files" --
// Replayed over landed commits, the
// planner reaches many test files at depth > 1 while the pre-commit RAN far fewer, so the 30-file budget
// was mostly unused and most measured verifier reds were a test the fast gate could have run. The
// selection below fills the budget with that reach, closest first, and DEFERS the remainder by name
// (never drops it): the post-merge verifier is still the backstop, it is just no longer the only one.
//
// The run order is: changed test files, then the PRECISE PINS, then depth-1 DIRECT importers, then the
// transitive reach, then a fallback component's lane.
//
// A HEAVY test file never takes a pin slot (see `isHeavyTestFile` below). A single heavy pin can turn
// a benign gate into a much slower one when run FIRST (as the pin rank does) --
// while pinning it buys nothing, because it is a heavy file the budget reaches anyway. HEAVY is the
// evidence-gated registry tools/lib-test-env.js#PER_FILE_TIMEOUT_MS; such a file keeps its natural place
// in `importers`/`fill` (still selected when the budget reaches it, deferred by name otherwise).
//
// WHY "pins", not "depth 0". An earlier attempt ranked by "depth 0 first". Depth 0 is NOT a precise
// signal: a real plan carries many depth-0 `run` rows. The cause is that a WIDE-GLOB contract
// (`memda-runtime-entry` globs `packages/agent/**`, `ctm-server-entry` the ctm server tree) marks
// every test under its tree a depth-0
// `{manifest}` owner the moment one file it globs changes -- a single key can be carried by most of
// the run rows -- and a `{selfDynamic}` row is depth 0 too. Sorting those by
// tier-then-path spends the 30-file budget on unrelated tier-0 files and still defers the red it meant
// to catch (a narrow pin whose only reason is a fan-out-7 read of
// `packages/ctm/bin/claude-hook.js`). A PIN is instead a reason whose KEY is carried by at most
// PIN_FANOUT_MAX `run` rows in this plan: a text read of the changed file, a NARROW contract, a
// precise exec. Fan-out is what separates "this test names the changed file" from "this test is one of
// many under a glob that happens to cover it".
//
// SYMBOL PINS are a third DERIVED pin source, alongside the
// `read:`/`exec:`/`manifest:` reasons the planner writes. A function whose body or signature the staged
// change touches is a SYMBOL; a `run`
// row whose test file's SOURCE TEXT names that symbol literally (word boundary) carries a
// `symbol:<name>` pin reason. Its key is `symbol:<name>` and its fan-out is the number of `run` rows
// naming it, gated by SYMBOL_FANOUT_MAX (16) rather than PIN_FANOUT_MAX (8) -- a literal mention of
// the exact changed function is stronger evidence than a shared read key, and the looser gate only
// re-ranks inside the fixed budget. A symbol pin ranks with the other pins (same PIN_BUDGET_SHARE cap,
// same heavy-file exclusion); ties on score break by how many distinct changed symbols the row names
// (more first), so a test naming two changed functions outranks one naming one. The candidate mentions
// arrive as an optional `symbolMentions` Map (`tools/lib-focused-symbol-pins.js`), built only over rows
// the planner ALREADY reached -- so a symbol pin re-ranks that reach and can never ADD a test the plan
// did not reach. Without `symbolMentions` this module's result is byte-identical to before (the
// `read:`/`exec:`/`manifest:` rule alone).
//
// SLICE PINS rank FIRST among the pins, ahead of every `read:`/`exec:`/`manifest:`/symbol pin. A row is
// a SLICE pin when its test file EVALUATES SOURCE TEXT -- the file text matches
// `tools/lib-focused-symbol-pins.js#SOURCE_EVALUATOR` (`vm.createContext` / `vm.runInContext` /
// `vm.runInNewContext` / `vm.runInThisContext` / `vm.compileFunction` / `vm.Script` / `new vm.Script` /
// `new Function(`) -- AND it names at least one changed symbol whose fan-out clears SYMBOL_FANOUT_MAX.
// Such a test hands the changed function's OWN TEXT to a sandbox, so a new free identifier or a
// signature change breaks it; a new `_leadModelSwitchBlocksWake` call a session-class VM sandbox did
// not define had to be taught to it. It is the most
// direct evidence a plan can carry, so it outranks a mere mention. Slice pins keep the SAME
// PIN_BUDGET_SHARE cap and the SAME heavy-file exclusion; they only take the pin slots first, ordered by
// their best symbol fan-out, then by symbol count, then tier/path. The evaluator Set arrives as the
// optional `sourceEvaluators` argument; absent it (or absent `symbolMentions`) the result is
// byte-identical to the symbol-pin rule above.
//
// Declared input -> test mappings. Symbol pins do not cover every census/pin test: a test whose real
// input is a COMPUTED path (a manifest a generator writes, a worker the browser copies) has no graph
// edge and no changed-function name to key on. Those are declared as NARROW contracts in
// `tests/test-contracts.json` (`mcp-tool-registry-census`, `feature-manifest-regeneration`,
// `phone-offline-shell-precache` are three such contracts the census named). A contract that lists at most
// PIN_FANOUT_MAX tests is a precise pin BY CONSTRUCTION -- its `manifest:<id>` key is carried by
// exactly those tests, so it clears the fan-out gate with no derivation at all. A NEW census/pin test
// whose input the graph cannot see precisely should get one rather than wait on a symbol that will
// never appear.

// The file budget. The changed test files plus their depth-1 importers are far fewer than
// this on a normal commit; the cap exists so a planner that hands back a large but non-broad selection
// still cannot grow into a second full gate.
const DEFAULT_TEST_FILE_BUDGET = 30;

// A pin reason is PRECISE when its key is carried by at most this many distinct `run` rows in the plan.
// A narrow contract or a single text reader is fan-out 1-2 and is a pin; a wide-glob contract
// (`memda-runtime-entry` globs a whole tree) is not. Chosen by replaying the landed plans:
// 4 is too tight -- it drops a narrow pin
// whose only reason is a fan-out-7 read of `packages/ctm/bin/claude-hook.js`
// -- and 16 admits keys with no known red behind them. 8 is the smallest value that keeps every known
// verifier red a pin while excluding the glob flood.
const PIN_FANOUT_MAX = 8;

// A `symbol:<name>` key is STRONGER evidence than a shared `read:`/`exec:`/`manifest:` key, so it gets
// its own, looser fan-out gate: a literal mention of the EXACT changed function is not the same weak
// signal as "some test read this file" (which is what makes the split-part read key fan out to
// hundreds). In a replay, `symbol:_startDeferredRestoreSession` was carried by more
// `run` rows than PIN_FANOUT_MAX 8 -- so the row was deferred; 16 admits it. Raising the gate only
// RE-RANKS rows the planner already reached, inside the FIXED 30-file budget (DEFAULT_TEST_FILE_BUDGET),
// so it cannot grow the run count or the wall time -- it can only choose better which 30 files run.
const SYMBOL_FANOUT_MAX = 16;

// The pins bucket may spend at most this share of the file budget. Beyond it, a pin keeps its natural
// place (importers by depth 1, fill by depth) instead of crowding out the change's own reach. A HEAVY
// file (tools/lib-test-env.js#PER_FILE_TIMEOUT_MS) never takes a pin slot at all: a single heavy pin
// can turn a benign gate into a much slower one, and pinning a heavy
// file gains nothing the budget does not already give it.
const PIN_BUDGET_SHARE = 2 / 3;

// A HEAVY test file is one on the evidence-gated registry tools/lib-test-env.js#PER_FILE_TIMEOUT_MS --
// a file whose REAL contract outgrew its path's tier, so it was given a per-file timeout ABOVE
// TIER_FILE_TIMEOUT_MS for that tier (the alternative names when a tier move is not available).
// Optional injection point: `selectFocusedTests({ isHeavyTest })`; the default is this predicate.
//
// Required LAZILY: tools/lib-test-env.js touches the filesystem at load (its OWNED_COMPONENT_PREFIXES
// resolves tools/lib-repo-layout.js#projectDirs once, via statSync/readFileSync), and this module stays
// fs-free at load so the selection rules remain pure unit-testable. The comparison reads the registry
// directly, NOT through fileTimeoutMsFor: that function's env override (CTM_TEST_FILE_TIMEOUT_MS /
// MEMDA_TEST_FILE_TIMEOUT_MS) applies to EVERY file and would otherwise make every file heavy. The key
// uses the same normalisation the registry is keyed on -- stripOwnedComponentPrefix(normalizeRelFile()).
let heavyTestEnv = null;
function isHeavyTestFile(file) {
  if (heavyTestEnv === null) heavyTestEnv = require('./lib-test-env');
  const rel = heavyTestEnv.stripOwnedComponentPrefix(String(file).split(path.sep).join('/'));
  const perFile = heavyTestEnv.PER_FILE_TIMEOUT_MS[rel];
  if (perFile === undefined) return false;
  return perFile > heavyTestEnv.TIER_FILE_TIMEOUT_MS[heavyTestEnv.tierForFile(file)];
}

// Cheapest tier first, so a full file budget spends itself on unit files: tests/ before
// tests-integration/ before tests-e2e/ (then tests-slow/, the most expensive of all). A path with no
// tier directory is treated as unit.
function tierOf(file) {
  if (/(^|\/)tests-slow\//.test(file)) return 3;
  if (/(^|\/)tests-e2e\//.test(file)) return 2;
  if (/(^|\/)tests-integration\//.test(file)) return 1;
  return 0;
}

// The smallest traversal depth at which the planner reached a row, or 0 when the planner named it by
// DIRECT evidence only. A `run` row carries its evidence in `reasons[]`: the GRAPH-derived reasons
// carry a numeric `depth` (tools/test-plan.js#buildPlan -- `depth === 1` is a direct importer of a
// changed file), while the DIRECT-evidence reasons carry none -- `{manifest}` (a `tests/test-contracts.json`
// contract owns the row), `{selfDynamic}` (a test with its own dynamic require site), `{chainInclude}`,
// `{changedSlowTest}`, `{quarantineLedger}`, `{unownedTestSelfSelect}`. The minimum over the reasons
// that DO carry a depth is the row's depth; a row with no depth at all is depth 0. Depth is used only
// for the importers/fill buckets -- the precise-pin ranking above replaces the old "depth 0 first"
// bucket, because a bare depth-0 test is not specific evidence (see the WHY note).
function depthOf(row) {
  let min = null;
  for (const reason of row.reasons || []) {
    if (reason && Number.isFinite(reason.depth)) min = min === null ? reason.depth : Math.min(min, reason.depth);
  }
  return min === null ? 0 : min;
}

// The KEY of a PIN reason, or null when the reason is not a pin candidate. A pin reason is one of:
//   (a) a text read / a declared `// @test-inputs:` input of the changed file `via` -- `{via, read: true}`;
//   (b) a `tests/test-contracts.json` contract that owns the row -- `{manifest: <id>}`;
//   (c) an exec reference to the changed file `via` -- `{via, exec: true}`.
// `{selfDynamic}`, `{chainInclude}`, `{changedSlowTest}`, `{quarantineLedger}`, `{unownedTestSelfSelect}`
// and a bare `{via, depth}` require edge are never pins. The key is what fan-out is counted over: two
// rows reading DIFFERENT files are different keys, and a read key and an exec key on the same `via`
// are different keys too.
function pinKey(reason) {
  if (!reason || typeof reason !== 'object') return null;
  if (typeof reason.manifest === 'string') return `manifest:${reason.manifest}`;
  if (typeof reason.via !== 'string') return null;
  if (reason.read === true) return `read:${reason.via}`;
  if (reason.exec === true) return `exec:${reason.via}`;
  return null;
}

// The KEY of a SYMBOL pin reason for one row, given the derived mention Map: `symbol:<name>` for every
// symbol this row's file names literally (tools/lib-focused-symbol-pins.js#symbolMentions). These keys
// are counted into the SAME fan-out map as `pinKey`'s but scored by their OWN looser `<= SYMBOL_FANOUT_MAX`
// gate (16, vs the reason gate's 8), so a symbol named by 1-16 `run` rows is a precise pin and one named by
// hundreds is not.
function symbolKeysFor(row, symbolMentions) {
  if (!symbolMentions) return [];
  const names = symbolMentions.get(row.file);
  return names ? [...names].map((name) => `symbol:${name}`) : [];
}

const byTierThenPath = (a, b) => tierOf(a) - tierOf(b) || a.localeCompare(b);

// Selection, in-process and unit-testable. Returns:
//   files            -- the selected test files, budget-bounded, in run order
//   pins             -- the PRECISE-PIN files that were selected (a prefix of `run`, after the changed
//                       test files); carried for the run record
//   deferred         -- the named remainder (file-budget overflow), never dropped silently
//   broad            -- the plan fell back repository-wide (or carried no dispositions): then `files`
//                       is the changed test files alone
//   reasons          -- the uncertainty reasons, sorted
//   changedTestFiles -- the changed test files (the first part of every selection)
//   reachedDeeper    -- how many planner `run` rows the file budget could NOT fit (pins, importers, fill)
//   fallbackKind     -- 'none' | 'component' | 'repository' | 'no-dispositions' (which case applied)
//   fallbackComponents -- the component ids a component-scoped fallback named
// `isHeavyTest(file)` is the injectable HEAVY predicate (default `isHeavyTestFile`); a heavy file is
// excluded from `pins` but keeps its natural place in `importers`/`fill`.
// `symbolMentions` is the optional derived `Map<file, Set<symbol>>` (tools/lib-focused-symbol-pins.js);
// its rows gain `symbol:<name>` pin keys scored exactly like the planner's own pin reasons. Omitted or
// null, the selection is byte-identical to the reason-only rule.
// `sourceEvaluators` is the optional derived `Set<file>` of `run`-row files that EVALUATE SOURCE TEXT
// (the same module's `collectSymbolMentions().sourceEvaluators`); a row in it that also names a
// gated symbol becomes a SLICE PIN and sorts FIRST among the pins. Omitted, null or empty, the result
// is byte-identical to the `symbolMentions`-only rule.
function selectFocusedTests({ plan, inventory, fileBudget = DEFAULT_TEST_FILE_BUDGET, isHeavyTest = isHeavyTestFile, symbolMentions = null, sourceEvaluators = null }) {
  const inTree = new Set(inventory);
  // tools/test-plan.js's `changes` are name-status RECORDS ({ status, from, to }), the shape
  // tools/test-plan.js#parseNameStatus produces -- not bare paths. `to` is the path this commit adds or
  // modifies, and a rename's `from` is the path the file used to have, so a changed test file reached
  // through either spelling is selected.
  const changedPaths = (plan.changes || []).flatMap((change) => (
    typeof change === 'string' ? [change] : [change.to, change.from]
  )).filter(Boolean);
  const changedTestFiles = [...new Set(changedPaths.filter((file) => inTree.has(file)))].sort();
  const uncertainty = Array.isArray(plan.uncertainty) ? plan.uncertainty : [];
  const dispositions = Array.isArray(plan.dispositions) ? plan.dispositions : [];
  const reasons = [...new Set(uncertainty.map((row) => row.reason).filter(Boolean))].sort();

  // A REPOSITORY-WIDE fallback is one uncertainty row that widened to `broad` (gate infrastructure, a
  // JS input the graph cannot place, an incomplete traversal, an unreadable declaration). A plan with
  // `fallback` set but NO dispositions to consult is treated the same way: there is nothing to fill
  // from, so the changed test files are the whole selection. Reworded from the precommit-miss census:
  // a COMPONENT-scoped fallback
  // (tools/test-plan.js#unownedPathOutcome, #classifyInputUncertainty -- `fallback: 'component'`) leaves
  // a usable plan, so it no longer narrows. One unowned JSON file in a large commit must not throw
  // away the importers of the other 26 files.
  const repositoryWide = uncertainty.some((row) => row.fallback === 'broad');
  const noDispositions = dispositions.length === 0;
  const broad = Boolean(plan.fallback) && (repositoryWide || noDispositions);
  const fallbackComponents = new Set(uncertainty
    .filter((row) => row.fallback === 'component' && row.component)
    .map((row) => row.component));

  let pins = [];
  let importers = [];
  let fill = [];
  let componentLane = [];
  // The rows a PRECISE SYMBOL key scored, for the caller's "N symbol pins" summary: a file here is one
  // whose pin came from (or was reinforced by) a changed function's name, not from a planner reason.
  let symbolScored = new Set();
  // The subset that is ALSO a SLICE pin -- names a gated changed symbol AND evaluates source text.
  let sliceScored = new Set();
  if (!broad) {
    const changedSet = new Set(changedTestFiles);
    const rows = dispositions.filter((row) => row.disposition === 'run' && !changedSet.has(row.file));
    // FAN-OUT: for each pin KEY, how many distinct `run` rows in the whole plan carry it. A narrow
    // contract or one text reader is fan-out 1; a wide-glob contract (`memda-runtime-entry`) is
    // hundreds. Counted over every `run` row (the changed test files included), so a key is not made
    // to look precise just because its rows are the ones that always run anyway.
    const fanout = new Map();
    for (const row of dispositions) {
      if (row.disposition !== 'run') continue;
      for (const key of new Set((row.reasons || []).map(pinKey).filter(Boolean))) {
        fanout.set(key, (fanout.get(key) || 0) + 1);
      }
    }
    // Symbol pins count into the SAME fan-out map: `symbol:<name>`'s fan-out is how many `run` rows
    // name that symbol (the mention Map was built over the plan's own `run` rows -- see
    // tools/lib-focused-symbol-pins.js#collectSymbolMentions -- so its entries are exactly those rows).
    if (symbolMentions) {
      for (const names of symbolMentions.values()) {
        for (const name of new Set(names)) fanout.set(`symbol:${name}`, (fanout.get(`symbol:${name}`) || 0) + 1);
      }
    }
    // PRECISE PINS: a `run` row (not a changed test file) carrying at least one reason whose key is
    // carried by at most PIN_FANOUT_MAX rows. Its score is the smallest such fan-out, so the most
    // specific pin runs first; ties are broken by cheapest tier then path. (A bare depth-0 row is NOT a
    // pin -- that was the imprecise bucket this replaces.) A symbol pin reason counts here too, so a row
    // reached only by a bare require edge but whose file NAMES a changed function becomes precise.
    const scored = new Map();
    for (const row of rows) {
      let score = null;
      for (const reason of row.reasons || []) {
        const key = pinKey(reason);
        if (key === null) continue;
        const f = fanout.get(key) || 0;
        if (f <= PIN_FANOUT_MAX) score = score === null ? f : Math.min(score, f);
      }
      // A symbol pin scores under its OWN, looser gate (SYMBOL_FANOUT_MAX). `syms` counts the DISTINCT
      // changed symbols this row names AND clears the gate -- the tie-break below, so a row naming two
      // changed functions outranks one naming one, before tier/path. `bestSymbol` is the SMALLEST such
      // fan-out: the slice-pin ordering key (and its non-null-ness is "names a gated symbol").
      let syms = 0;
      let bestSymbol = null;
      for (const key of symbolKeysFor(row, symbolMentions)) {
        const f = fanout.get(key) || 0;
        if (f <= SYMBOL_FANOUT_MAX) {
          score = score === null ? f : Math.min(score, f);
          syms += 1;
          bestSymbol = bestSymbol === null ? f : Math.min(bestSymbol, f);
          symbolScored.add(row.file);
        }
      }
      const slice = bestSymbol !== null && Boolean(sourceEvaluators) && sourceEvaluators.has(row.file);
      if (slice) sliceScored.add(row.file);
      if (score !== null) scored.set(row.file, { score, syms, slice, bestSymbol });
    }
    const pinCap = Math.max(0, Math.floor(fileBudget * PIN_BUDGET_SHARE));
    // SLICE pins first (a test that runs the changed function's own text is the most direct evidence),
    // ordered by their best symbol fan-out, then symbol count, then tier/path; then every other pin in
    // today's order (score ascending, then symbol count, then tier/path). WITH `sourceEvaluators` absent
    // every `slice` is false, so the first branch never fires and the order is exactly today's.
    pins = [...scored.entries()]
      .filter(([file]) => !isHeavyTest(file))
      .sort((a, b) => {
        if (a[1].slice !== b[1].slice) return a[1].slice ? -1 : 1;
        if (a[1].slice) return a[1].bestSymbol - b[1].bestSymbol || b[1].syms - a[1].syms || byTierThenPath(a[0], b[0]);
        return a[1].score - b[1].score || b[1].syms - a[1].syms || byTierThenPath(a[0], b[0]);
      })
      .map(([file]) => file)
      .slice(0, pinCap);
    // DIRECT importers (a `run` row the planner reached at depth 1 -- it requires a changed file
    // itself) are the change's closest transitively-reached neighbours; they run after the pins,
    // cheapest tier first. A pin past the cap keeps its natural place here (its depth is 1).
    importers = [...new Set(rows.filter((row) => depthOf(row) === 1).map((row) => row.file))].sort(byTierThenPath);
    // Everything else the planner reached (depth 0 by direct evidence, or depth > 1 transitively): fill
    // the remaining budget by closeness (smallest depth), then cheapest tier, then path. Whatever does
    // not fit is deferred by name, never dropped.
    fill = [...new Map(rows
      .filter((row) => depthOf(row) !== 1)
      .map((row) => [row.file, depthOf(row)])
      .sort((a, b) => a[1] - b[1] || byTierThenPath(a[0], b[0])))].map(([file]) => file);
    // A COMPONENT-scoped fallback also names its component's own lane: the plan's
    // `scheduled-broad-lane` rows for the fallback component (tools/test-plan.js#buildPlan sets exactly
    // those when `componentFallbacks.has(projectFor(file))`; tools/test-plan-consumer.js#requiredPlanFiles
    // treats them as required contracts). They are added AFTER the change's own reach, so a full budget
    // still spends itself on what the change touches before an uncertain component's wider lane.
    if (fallbackComponents.size) {
      componentLane = [...new Set(dispositions
        .filter((row) => row.disposition === 'scheduled-broad-lane'
          && fallbackComponents.has(row.project)
          && !changedSet.has(row.file))
        .map((row) => row.file))].sort(byTierThenPath);
    }
  }
  // Changed test files are the point of the exercise, so they take the budget first; the precise pins,
  // then depth-1 direct importers, then the rest of the planner's reach, then a fallback component's
  // lane fill the rest. A pin past the cap already sits in `importers`/`fill` at its natural depth, so
  // the final dedupe keeps it there and never lists a file twice. Whatever does not fit is DEFERRED to
  // the post-merge verifier, never dropped silently.
  const prioritized = [...new Set([...changedTestFiles, ...pins, ...importers, ...fill, ...componentLane])];
  const run = prioritized.slice(0, fileBudget);
  const runSet = new Set(run);
  // The planner `run` rows the change reaches but the file budget could not fit: still counted, so a
  // reader sees how much reach is left to the post-merge verifier. Every bucket of the planner's own
  // reach counts (pins, depth 1, depth != 1); the fallback `componentLane` never does.
  const reachedDeeper = [...new Set([...pins, ...importers, ...fill])].filter((file) => !runSet.has(file)).length;
  return {
    files: run,
    pins: pins.filter((file) => runSet.has(file)),
    deferred: prioritized.slice(fileBudget),
    broad,
    reasons,
    changedTestFiles,
    reachedDeeper,
    // The SELECTED pin files a PRECISE SYMBOL key scored: carried so the caller's summary can say how
    // many symbol pins were selected. Empty without `symbolMentions`.
    symbolPins: pins.filter((file) => runSet.has(file) && symbolScored.has(file)),
    // The SELECTED pins that are also SLICE pins (name a gated changed symbol AND evaluate source
    // text). A subset of `symbolPins`; empty without `sourceEvaluators`.
    slicePins: pins.filter((file) => runSet.has(file) && sliceScored.has(file)),
    fallbackKind: broad ? (repositoryWide ? 'repository' : 'no-dispositions') : (plan.fallback ? 'component' : 'none'),
    fallbackComponents: [...fallbackComponents].sort(),
  };
}

module.exports = { DEFAULT_TEST_FILE_BUDGET, PIN_FANOUT_MAX, SYMBOL_FANOUT_MAX, PIN_BUDGET_SHARE, tierOf, depthOf, isHeavyTestFile, selectFocusedTests };

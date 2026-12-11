#!/usr/bin/env node
'use strict';

// A ratchet over the three structural numbers that make one change's blast
// radius large. "A lint computes, from the import graph, (a) the number of source files
// reaching more than 25 % of tests, (b) the size of packages/ctm/db.js's forward closure,
// (c) the size of the largest dependency cycle, and fails when any exceeds its checked-in ceiling.
// Ceilings start at today's values (59, 539, 55) and only move down outside an isolated ledger
// commit."
//
// The graph itself is NOT built here: tools/test-impact-graph.js owns the import graph (require/import
// edges resolved over DEFAULT_ROOTS), and this lint reads it through that module's exported
// loadOrBuildGraph -- one graph, one answer to "what is impacted" (a second graph builder
// would be a second answer). computeReach folds a materialized A4 split family (an entry.js plus
// its part/handler/helper/method/init files, see splitFamilyRootOf below) into the entry's name
// before counting any of the three numbers -- the graph's own edges are never rewritten, only the
// counting -- so a module split into more or fewer physical files by one tree's layout counts as
// the same logical module another tree's layout counts. The three numbers,
// with the definitions this file implements, over the default roots:
//
//   hubFilesOver25Pct  Non-test source files whose REVERSE closure -- the test files that
//                      transitively import them -- holds more than 25 % of all test files.
//                      "Test file" is any graph node matching /\.test\.js$/ (the same predicate
//                      tools/test-plan.js:618 uses for isTestFile).
//   dbForwardClosure   Files in the FORWARD (import) closure of packages/ctm/db.js,
//                      INCLUDING db.js itself: db.js plus every file it transitively requires.
//                      The convention is inclusive because that is the number the ceiling records.
//   largestCycle       Files in the largest strongly connected component (Tarjan, iterative -- a
//                      recursive Tarjan overflows the stack on this graph), all under
//                      packages/ctm/server/parts. A size-1 SCC is not a cycle and is reported as 0.
//
// CLI:
//   node tools/test-reach-lint.js --config lint/test-reach-baseline.json [--changed-from <file>]
//     exits 1 when any number exceeds its ceiling, naming the offending files (every hub over
//     25 %, the closure files as `<importer> -> <file>` edges on a BFS path from db.js, the cycle
//     members). The db.js closure list names only the files THIS change pulled in -- the changed
//     set comes from --changed-from, else the commit gate's own $GATE_TMP/changed-files.nul, else
//     two git diffs -- capped at FAILURE_LIST_CAP lines with a `... K more` pointer at --report;
//     with no changed set it prints the first cap closure lines and says the list was missing.
//   node tools/test-reach-lint.js --config lint/test-reach-baseline.json --report
//     prints the three numbers, their ceilings and the top 40 files by reach and by churn x reach
//     (churn = commits touching the file in the last 30 days, ONE `git log` call total), and always
//     exits 0.
//
// This file is a ratchet reader only: it never edits lint/test-reach-baseline.json, never breaks a
// cycle and never touches packages/ctm/db.js or its closure.

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const graphLib = require('./test-impact-graph.js');
const { projectDirs } = require('./lib-repo-layout.js');

const REPO_ROOT = path.resolve(__dirname, '..');
const DEFAULT_CONFIG = 'lint/test-reach-baseline.json';
// The test-file predicate: one convention for the graph, shared with tools/test-plan.js:618.
const TEST_FILE_RE = /\.test\.js$/;
// The module whose forward closure is ratcheted. The directory comes
// from the ONE layout table (tools/lib-repo-layout.js), exactly as tools/test-plan.js derives its
// project directories, so the OSS export -- where CTM sits at packages/ctm/ -- resolves its OWN
// path instead of naming a directory that tree does not have. Repo-relative, posix, no `..`.
const CTM_DIR = projectDirs(REPO_ROOT).ctm;
if (!CTM_DIR) throw new Error(`tools/lib-repo-layout.js resolved no ctm project directory under ${REPO_ROOT}`);
const DB_FILE = path.posix.join(CTM_DIR, 'db.js');
const HUB_SHARE = 0.25;
const TOP_N = 40;
const CHURN_DAYS = 30;
// Follow-up: the db.js closure failure list is a list of what THIS change pulled in, so
// it is capped -- 538 lines of closure is not a message the engineer reading a failed commit can
// act on. The full list stays one `--report` away.
const FAILURE_LIST_CAP = 20;
// The trunk a change set is measured against: the same default base `tools/test-plan.js:582`
// (`base = 'main'`) and `tools/test-gate.sh:2424`/`:3079` use for the changed lanes. There is no
// shared constant to import -- the planner spells it literally too.
const TRUNK_BRANCH = 'main';
const CEILING_KEYS = Object.freeze(['hubFilesOver25Pct', 'dbForwardClosure', 'largestCycle']);
// The
// cheap remedy, printed on a FAILURE ahead of the isolated-commit sentence. Cutting an import edge is an
// ordinary commit; raising the ceiling is an isolated ledger commit (the escape hatch, printed
// last). This file stays a reader -- it never edits lint/test-reach-baseline.json, never breaks a
// cycle and never touches packages/ctm/db.js.
const REMEDY_LINE = '[test-reach-lint] cheapest remedy: cut an import edge into the hubs above '
  + '(leaf module / caller-injected value); the ceiling is the last resort.';

// ---------------------------------------------------------------------------
// Graph access (the injection seam)
// ---------------------------------------------------------------------------

// `graph` is `{ nodes, edges, isTest(file) }`. `edges` may be a Map<file, Iterable<file>> (what
// tools/test-impact-graph.js exposes) or a function(file) -> Iterable<file>; `nodes` may be omitted
// only for the Map form, where the node set is the keys plus every target. A fixture test passes
// its own `{ nodes, edges, isTest }` object, so no number below depends on the real tree.
function graphOut(graph, node) {
  const edges = graph.edges;
  if (!edges) return [];
  if (typeof edges === 'function') return edges(node) || [];
  return edges.get(node) || [];
}

function graphNodes(graph) {
  if (graph.nodes) return [...new Set(graph.nodes)];
  const out = new Set();
  if (graph.edges instanceof Map) {
    for (const [from, targets] of graph.edges) {
      out.add(from);
      for (const target of targets) out.add(target);
    }
  } else if (Array.isArray(graph.edges) || graph.edges instanceof Set) {
    for (const node of graph.edges) out.add(node);
  }
  return [...out];
}

// impactGraphAdapter(graph) -> the `{ nodes, edges, isTest }` shape computeReach consumes, over the
// import graph tools/test-impact-graph.js built. Keys of `edges` and `reverse` are the parsed files
// plus every resolved edge target; the union is the node set (forward-only walkers still see a
// target that never parsed).
function impactGraphAdapter(graph, isTest = (file) => TEST_FILE_RE.test(file)) {
  const nodes = new Set([...graph.edges.keys(), ...(graph.reverse ? graph.reverse.keys() : [])]);
  return { nodes: [...nodes], edges: graph.edges, isTest };
}

// ---------------------------------------------------------------------------
// reach: reverse closure, per source file
// ---------------------------------------------------------------------------

// reverseReach(graph, tests, canonicalFile) -> Map<file, number>
// For every test file, a forward BFS over the import graph marks each file whose transitive
// closure contains it; the counter on a file is therefore the number of DISTINCT tests that
// reach it -- exactly the reverse closure, computed from the forward edges once per test
// (a reverse BFS per source file would be the same answer at 4,356x the cost). The BFS itself
// always walks the graph's own, unmodified edges -- `canonicalFile` (default: identity, see
// splitFamilyRootOf below) only changes which KEY a visit is CREDITED to: a test that visits two
// files canonicalFile folds together counts as reaching that family once, not twice, without the
// traversal itself ever treating the two files as the same node (which could manufacture reachable
// pairs -- and, worse, cycles -- that do not exist in the real edges).
function reverseReach(graph, tests, canonicalFile = (file) => file) {
  const reach = new Map();
  for (const test of tests) {
    const seen = new Set([test]);
    const queue = [test];
    for (let head = 0; head < queue.length; head += 1) {
      for (const next of graphOut(graph, queue[head])) {
        if (seen.has(next)) continue;
        seen.add(next);
        queue.push(next);
      }
    }
    const families = new Set();
    for (const file of seen) {
      if (file === test) continue; // a test's own reach of itself is never counted
      families.add(canonicalFile(file));
    }
    for (const family of families) reach.set(family, (reach.get(family) || 0) + 1);
  }
  return reach;
}

// ---------------------------------------------------------------------------
// forward closure and cycles
// ---------------------------------------------------------------------------

// forwardClosure(graph, from, excludedEdgesOf) -> { files: string[] sorted, importerOf: Map }
// BFS from `from` over the import edges. `importerOf` records the FIRST importer on a BFS path
// from `from`, which is what the failure message prints as `<importer> -> <file>`: a newly added
// file names the edge that pulled it in. `from` itself is in `files` (the inclusive
// convention documented above) but has no importer.
// `excludedEdgesOf` (optional Set, default none) is the set of files whose OUTGOING edges are not
// followed -- the same BFS on the same graph, asking what the tree looks like once those files'
// imports are removed. The seed keeps its own out-edges only because callers leave `from` out of
// that set: computeReach's closureWithout deletes DB_FILE from it for exactly that reason.
function forwardClosure(graph, from, excludedEdgesOf = null) {
  const importerOf = new Map();
  const seen = new Set([from]);
  const queue = [from];
  for (let head = 0; head < queue.length; head += 1) {
    const node = queue[head];
    const targets = excludedEdgesOf && excludedEdgesOf.has(node) ? [] : graphOut(graph, node);
    for (const next of targets) {
      if (seen.has(next)) continue;
      seen.add(next);
      importerOf.set(next, node);
      queue.push(next);
    }
  }
  return { files: [...seen].sort(), importerOf };
}

// largestStronglyConnectedComponent(graph, nodes, canonicalFile) -> string[] (unsorted, raw
// component members -- NOT folded; the caller dedupes by canonicalFile for its own reporting).
// Iterative Tarjan over the graph's own, unmodified edges (folding edges here, instead of only
// the comparison below, could manufacture a cycle between two files that import unrelated things
// and merely happen to share a canonicalFile family with something that cycles). The returned
// component is the largest SCC with more than one DISTINCT family (a size-1 SCC, or an SCC that is
// entirely one split family, is not a cycle). Deterministic: `nodes` is walked in the caller's
// sorted order and a component replaces the recorded best only when it covers strictly more
// distinct families -- not merely more raw files, so a small SCC spanning many real files is never
// passed over for a large SCC that is mostly one file's own split parts.
function largestStronglyConnectedComponent(graph, nodes, canonicalFile = (file) => file) {
  const index = new Map();
  const low = new Map();
  const onStack = new Set();
  const stack = [];
  let counter = 0;
  let best = [];
  let bestFamilies = 0;
  const push = (node) => {
    index.set(node, counter);
    low.set(node, counter);
    counter += 1;
    stack.push(node);
    onStack.add(node);
  };
  for (const start of nodes) {
    if (index.has(start)) continue;
    push(start);
    const frames = [{ node: start, at: 0, out: [...graphOut(graph, start)] }];
    while (frames.length) {
      const frame = frames[frames.length - 1];
      if (frame.at < frame.out.length) {
        const next = frame.out[frame.at];
        frame.at += 1;
        if (!index.has(next)) {
          push(next);
          frames.push({ node: next, at: 0, out: [...graphOut(graph, next)] });
        } else if (onStack.has(next)) {
          low.set(frame.node, Math.min(low.get(frame.node), index.get(next)));
        }
        continue;
      }
      frames.pop();
      if (low.get(frame.node) === index.get(frame.node)) {
        const component = [];
        for (;;) {
          const member = stack.pop();
          onStack.delete(member);
          component.push(member);
          if (member === frame.node) break;
        }
        const familyCount = new Set(component.map(canonicalFile)).size;
        if (familyCount > bestFamilies) { best = component; bestFamilies = familyCount; }
      }
      if (frames.length) {
        const parent = frames[frames.length - 1].node;
        low.set(parent, Math.min(low.get(parent), low.get(frame.node)));
      }
    }
  }
  return bestFamilies > 1 ? best.sort() : [];
}

// ---------------------------------------------------------------------------
// split-family collapsing: a materialized A4 split is one logical module
// ---------------------------------------------------------------------------

// A4 (tools/split-section.js, docs/contributing/split-files.md) moves a contiguous run of
// top-level statements out of a large file into section files that share bindings with the entry
// at load time (module-link.js). Those sections are real files with real require() edges -- this
// is about counting them as ONE logical module for the three ratcheted numbers, not about the
// import graph itself (tools/test-impact-graph.js owns that; this stays a reader of it, per :47-48).
// A tree that materializes a split differently (more or fewer part files, a hand split) turns one
// logical module into N graph nodes, each counted on its own: the entry's reach is divided across
// part-01.js, part-02.js, ..., so a part reached by just enough tests on its own can cross the hub
// threshold the whole module would not have crossed undivided, and the db.js closure counts N
// files where another tree, splitting the same module differently (or not materializing it as
// separate files at all), counts a different N. splitFamilyRootOf maps a part back to the entry it
// belongs to, so hubFilesOver25Pct, dbForwardClosure and largestCycle count the same logical module
// regardless of how many files its own tree happens to split it into.
//
// The shapes this repo has produced, both A4-run on <entry>.js, an entry-named directory sibling to
// <entry>.js:
//   <dir>/<entry>/part-01.js, handlers-a.js, helpers-a.js, methods-a.js, state.js   (depth 1: the
//     part sits directly in the entry-named directory)
//   <dir>/<entry>/init/01.js, <dir>/<entry>/parts/01-name.js                        (depth 2: an
//     extra 'init' or 'parts' directory nests one level under the entry-named directory)
// A part belongs to the first ancestor directory, at most SPLIT_FAMILY_MAX_DEPTH levels up, whose
// OWN parent holds a sibling file named "<that directory's basename>.js" -- the entry. A test file
// is never folded: no observed split family holds one, and a test's own identity must never hide
// inside a production module's reach.
const SPLIT_FAMILY_MAX_DEPTH = 2;

function splitFamilyRootOf(file, nodeSet, isTest) {
  if (isTest(file)) return file;
  let dir = path.posix.dirname(file);
  for (let depth = 0; depth < SPLIT_FAMILY_MAX_DEPTH; depth += 1) {
    if (dir === '.' || dir === '/') return file;
    const parent = path.posix.dirname(dir);
    const base = path.posix.basename(dir);
    const entry = parent === '.' ? `${base}.js` : `${parent}/${base}.js`;
    if (entry !== file && nodeSet.has(entry)) return entry;
    dir = parent;
  }
  return file;
}

// buildCanonicalFile(graph) -> canonicalFile(file) -> file, closed over this graph's own node set
// and isTest predicate. Never mutates or re-derives the graph's edges -- the three BFS-based
// functions above always walk the real edges; only the counting functions below fold their output
// by this canonical name.
function buildCanonicalFile(graph) {
  const isTest = graph.isTest || ((file) => TEST_FILE_RE.test(file));
  const nodeSet = new Set(graphNodes(graph));
  return (file) => splitFamilyRootOf(file, nodeSet, isTest);
}

// foldClosureByFamily({ files, importerOf }, canonicalFile) -> { files, importerOf } with every
// split-part folded into its entry (first occurrence wins, overridden by the entry's own importer
// if the entry itself is also a raw closure member -- `files` already arrives sorted, and
// "entry.js" sorts before "entry/part-01.js" ('.' < '/'), so the override only matters when the
// entry is NOT the first raw member of its family, e.g. a part reached without the entry itself
// being required anywhere in the closure).
function foldClosureByFamily(rawClosure, canonicalFile) {
  const files = [];
  const importerOf = new Map();
  const seen = new Set();
  for (const file of rawClosure.files) {
    const family = canonicalFile(file);
    if (!seen.has(family)) {
      seen.add(family);
      files.push(family);
      // The importer is itself a raw node -- fold it to its own family's name too, or a part that
      // imports outside its family (e.g. entry/part-01.js -> sub.js) would misname the edge as
      // coming from the part instead of the one logical module the part belongs to.
      if (rawClosure.importerOf.has(file)) importerOf.set(family, canonicalFile(rawClosure.importerOf.get(file)));
    } else if (file === family && rawClosure.importerOf.has(file)) {
      importerOf.set(family, canonicalFile(rawClosure.importerOf.get(file)));
    }
  }
  // DB_FILE (the closure's seed) leads the list; every other family stays sorted after it. The
  // db.js closure is presented from its seed outward, and closureFailureLines' DB_FILE filter still
  // yields a sorted remainder.
  files.sort((a, b) => (a === DB_FILE ? -1 : b === DB_FILE ? 1 : (a < b ? -1 : 1)));
  return { files, importerOf };
}

// ---------------------------------------------------------------------------
// computeReach (the exported, fixture-testable core)
// ---------------------------------------------------------------------------

// computeReach(graph) -> {
//   hubFilesOver25Pct, hubs: [{ file, reach, pct }],   // > 25 % of all test files, reach desc
//   dbForwardClosure, dbClosureFiles, dbClosurePaths,   // inclusive of DB_FILE; paths: file -> importer
//   closureWithout(changed) -> Set<file>,               // the closure without the changed files' out-edges
//   dbFile, dbInGraph,                                  // the resolved path, and whether the graph has it
//   largestCycle, cycleMembers,                         // largest SCC with > 1 member, sorted
//   testFiles, reachByFile,                             // inputs the report needs (counts + per-file reach)
// }
function computeReach(graph) {
  const isTest = graph.isTest || ((file) => TEST_FILE_RE.test(file));
  const nodes = graphNodes(graph).sort();
  // A materialized A4 split family (splitFamilyRootOf) counts as the one logical module a
  // virtual-split tree already counts it as: hubFilesOver25Pct folds a test's reach of ANY family
  // member into one hit for the family (reverseReach), and dbForwardClosure / largestCycle count
  // distinct families rather than distinct files (foldClosureByFamily, the canonicalFile param on
  // largestStronglyConnectedComponent). The graph's own edges and every BFS above stay on the real,
  // unfolded nodes throughout -- only the counting step folds by name.
  const canonicalFile = buildCanonicalFile(graph);
  const testFiles = nodes.filter((file) => isTest(file));
  const testSet = new Set(testFiles);
  const reachByFile = reverseReach(graph, testFiles, canonicalFile);

  const threshold = testFiles.length * HUB_SHARE;
  const hubs = [...reachByFile]
    .filter(([file, count]) => !testSet.has(file) && count > threshold)
    .map(([file, count]) => ({ file, reach: count, pct: testFiles.length ? Number(((100 * count) / testFiles.length).toFixed(1)) : 0 }))
    .sort((a, b) => b.reach - a.reach || (a.file < b.file ? -1 : 1));

  // A missing db.js is not a closure of 1: a graph that never parsed the module says nothing about
  // its blast radius, and reporting the seed node as the whole closure would read as "no growth".
  // `dbInGraph` is what checkCeilings fails on.
  const dbInGraph = nodes.includes(DB_FILE);
  const rawDb = forwardClosure(graph, DB_FILE);
  const db = foldClosureByFamily(rawDb, canonicalFile);
  const cycleMembersRaw = largestStronglyConnectedComponent(graph, nodes, canonicalFile);
  const cycleMembers = [...new Set(cycleMembersRaw.map(canonicalFile))].sort();

  // closureWithout(changed) -> Set<file>: the same BFS on the same graph, with the changed files'
  // own out-edges removed -- "what does the closure look like once this change's imports are gone".
  // A file is ATTRIBUTED to the change when it is in `db.files` but not in this set
  // (checkCeilings -> closureFailureLines). db.js keeps its seed edges even when it is itself
  // changed: dropping them would empty the closure and attribute nothing at all. A changed db.js is
  // therefore attributed THROUGH the files it imports that are themselves changed -- precisely the
  // files whose out-edges this removes. The result is folded the same way `db` is, so it compares
  // against `dbClosureFiles` by the same (canonical) names.
  const closureWithout = (changed) => {
    const excluded = new Set(changed);
    excluded.delete(DB_FILE);
    const raw = forwardClosure(graph, DB_FILE, excluded).files;
    return new Set(raw.map(canonicalFile));
  };

  return {
    hubFilesOver25Pct: hubs.length,
    hubs,
    dbForwardClosure: db.files.length,
    dbClosureFiles: db.files,
    dbClosurePaths: db.importerOf,
    closureWithout,
    dbFile: DB_FILE,
    dbInGraph,
    largestCycle: cycleMembers.length,
    cycleMembers,
    testFiles: testFiles.length,
    reachByFile,
  };
}

// closureFailureLines(result, changed, cap, changedSource) -> string[]
// Pure. The db.js closure failure LIST. With a changed set, only the files attributed to it -- in
// the full closure but not in the closure recomputed without the changed files' out-edges -- sorted
// (dbClosureFiles is sorted, and filtering preserves that), at most `cap` of them, followed by the
// count of the rest and the --report pointer. With no changed set -- or a changed set this result
// cannot recompute the closure from -- the first `cap` closure files in the closure's own order are
// printed instead, and both the leading and the trailing line say which of those two it was
// (`changedSource` carries the reason a git call or a list file failed, so the reader is never left
// guessing why nothing was attributed).
function closureFailureLines(result, changed, cap, changedSource) {
  const closure = result.dbClosureFiles.filter((file) => file !== DB_FILE);
  // Attribution needs both halves: a changed set, and the result's own closureWithout (a result
  // built by hand, as the --report case in tests/file-size-lint.test.js does, carries no graph).
  const canAttribute = changed.length > 0 && typeof result.closureWithout === 'function';
  const lines = [];
  if (canAttribute) {
    const reduced = result.closureWithout(changed);
    const attributed = closure.filter((file) => !reduced.has(file));
    lines.push(`  ${attributed.length} of ${closure.length} closure file(s) attributed to ${changed.length} changed file(s):`);
    for (const file of attributed.slice(0, cap)) lines.push(`  ${result.dbClosurePaths.get(file)} -> ${file}`);
    const rest = attributed.length - cap;
    if (rest > 0) lines.push(`  ... ${rest} more attributed file(s); run node tools/test-reach-lint.js --report for the full closure`);
    return lines;
  }
  const missing = changed.length
    ? `changed-file list given (${changed.length} file(s)) but this result carries no graph to recompute the closure`
    : `no changed-file list was available${changedSource ? `: ${changedSource}` : ''}`;
  lines.push(`  ${missing}; first ${Math.min(cap, closure.length)} of ${closure.length} closure file(s):`);
  for (const file of closure.slice(0, cap)) lines.push(`  ${result.dbClosurePaths.get(file)} -> ${file}`);
  const rest = closure.length - cap;
  if (rest > 0) lines.push(`  ... ${rest} more closure file(s); run node tools/test-reach-lint.js --report for the full closure (${missing})`);
  return lines;
}

// checkCeilings(result, ceilings, opts) -> { ok, failures: string[] }
// Pure -- it reads the graph only through the result it is given (result.closureWithout) and never
// touches the fs, git or the environment; the changed-file list arrives already resolved in
// `opts.changedFiles` (string[] or Set of repo-relative paths) and `opts.changedSource` (the
// human-readable reason that list is what it is). An exceeded ceiling contributes lines naming what
// grew ("prints the file that crossed 25 % or the edge that grew the closure").
// drives this directly with a fixture graph whose added edge pulls one new file into the db.js
// closure, and reads the edge from it. The hub and cycle lists are unchanged and uncapped; only the
// db.js closure list is capped (FAILURE_LIST_CAP, or opts.cap).
function checkCeilings(result, ceilings, opts = {}) {
  const failures = [];
  const cap = Number.isInteger(opts.cap) && opts.cap > 0 ? opts.cap : FAILURE_LIST_CAP;
  const changed = [...new Set(opts.changedFiles || [])].sort();
  // An unparsed db.js is a hard failure on its own, never "closure 1 <= ceiling": the closure
  // number would be the seed node alone, which reads as "this module grew nothing".
  if (!result.dbInGraph) return { ok: false, failures: [`db.js not in the import graph: ${result.dbFile}`] };
  if (result.hubFilesOver25Pct > ceilings.hubFilesOver25Pct) {
    failures.push(`hubFilesOver25Pct ${result.hubFilesOver25Pct} > ceiling ${ceilings.hubFilesOver25Pct}; every source file over ${HUB_SHARE * 100}% of ${result.testFiles} test file(s):`);
    for (const hub of result.hubs) failures.push(`  ${hub.file} reach=${hub.reach} (${hub.pct}%)`);
  }
  if (result.dbForwardClosure > ceilings.dbForwardClosure) {
    failures.push(`dbForwardClosure ${result.dbForwardClosure} > ceiling ${ceilings.dbForwardClosure}; ${DB_FILE} forward closure (${result.dbForwardClosure} files including ${DB_FILE}), each file named by the importer that reaches it from ${DB_FILE}:`);
    failures.push(...closureFailureLines(result, changed, cap, opts.changedSource));
  }
  if (result.largestCycle > ceilings.largestCycle) {
    failures.push(`largestCycle ${result.largestCycle} > ceiling ${ceilings.largestCycle}; members of the largest strongly connected component:`);
    for (const member of result.cycleMembers) failures.push(`  ${member}`);
  }
  return { ok: failures.length === 0, failures };
}

// ---------------------------------------------------------------------------
// churn (report only): commits touching a file in the last 30 days, ONE git call
// ---------------------------------------------------------------------------

// churnByFile(rootDir) -> Map<file, number>. A single `git log --since=30.days --name-only
// --format=` (empty format: paths only), every non-empty line a touched path. A git failure is not
// fatal -- the report prints churn 0 -- but it is never silent (the caller prints the reason).
function churnByFile(rootDir, days = CHURN_DAYS) {
  const result = spawnSync('git', ['log', `--since=${days}.days`, '--name-only', '--format='], {
    cwd: rootDir, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024,
  });
  if (result.status !== 0) {
    return { churn: new Map(), error: String(result.error?.message || result.stderr || `git log exited ${result.status}`).trim() };
  }
  const churn = new Map();
  for (const raw of result.stdout.split('\n')) {
    const file = raw.trim();
    if (!file) continue;
    churn.set(file, (churn.get(file) || 0) + 1);
  }
  return { churn, error: null };
}

function churnTimesReach(result, churn) {
  const rows = [];
  for (const [file, count] of churn) {
    const reach = result.reachByFile.get(file) || 0;
    if (!reach) continue;
    rows.push({ file, churn: count, reach, churnTimesReach: count * reach });
  }
  return rows.sort((a, b) => b.churnTimesReach - a.churnTimesReach || (a.file < b.file ? -1 : 1));
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

// parseChangedList(text) -> string[]
// A changed-file list in either spelling this repository already writes: newline-separated (the
// --changed-from file) or NUL-separated (the gate's `--files-from` lists, tools/test-gate.sh:2310).
// Repo-relative posix paths; blank entries dropped, duplicates collapsed, first-seen order kept.
// Pure: no fs, no git, no environment.
function parseChangedList(text) {
  if (typeof text !== 'string') return [];
  return [...new Set(text.split(/[\0\r\n]+/).map((line) => line.trim()).filter(Boolean))];
}

// resolveChangedFiles(changedFromPath, env) -> { files: string[], source: string }
// The changed-file list the closure failure list attributes through, in the order the brief fixes:
//   1. --changed-from <file> (repo-relative, resolved against REPO_ROOT);
//   2. else the commit gate's OWN change list. tools/test-gate.sh:2310 writes the plan's change set,
//      NUL-separated and relative to $ROOT, to "$GATE_TMP/changed-files.nul" (and
//      "fast-changed-files.nul" on the --fast lanes), and exports GATE_TMP -- so the gate already
//      hands its child tools this file and no new variable is needed in that script (it is not
//      edited: isolated-commit/brief). $GATE_TMP is removed when the gate exits, so this is opportunistic;
//   3. else two `git diff --name-only` calls, one spawnSync each: `main...HEAD` is git's own
//      spelling of `<merge-base(main, HEAD)>..HEAD` (the three-dot form tools/test-plan.js:131 uses)
//      and a bare `HEAD` carries the staged and unstaged worktree.
// A git failure is not fatal: it is "no changed set", with the reason in `source`, printed in the
// failure header -- never silent, never a second guess at the graph.
function resolveChangedFiles(changedFromPath, env = process.env) {
  if (changedFromPath) {
    const listPath = path.resolve(REPO_ROOT, changedFromPath);
    try {
      return { files: parseChangedList(fs.readFileSync(listPath, 'utf8')), source: `--changed-from ${changedFromPath}` };
    } catch (error) {
      // HANDLE: an unreadable list is an empty changed set, and the reason reaches the header.
      return { files: [], source: `--changed-from ${changedFromPath} could not be read: ${error.message}` };
    }
  }
  for (const name of ['changed-files.nul', 'fast-changed-files.nul']) {
    if (!env.GATE_TMP) continue;
    const gateList = path.join(env.GATE_TMP, name);
    if (!fs.existsSync(gateList)) continue;
    try {
      return { files: parseChangedList(fs.readFileSync(gateList, 'utf8')), source: `$GATE_TMP/${name}` };
    } catch (error) {
      // HANDLE: same as above -- no changed set, reason in the header.
      return { files: [], source: `$GATE_TMP/${name} could not be read: ${error.message}` };
    }
  }
  const files = new Set();
  for (const range of [`${TRUNK_BRANCH}...HEAD`, 'HEAD']) {
    const result = spawnSync('git', ['diff', '--name-only', range], { cwd: REPO_ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
    if (result.error || result.status !== 0) {
      // One line, not git's whole usage text: the header carries the reason, not a manual.
      const stderrLine = String(result.stderr || '').split('\n').map((line) => line.trim()).find(Boolean) || '';
      const reason = result.error ? result.error.message : stderrLine || `exited ${result.status}`;
      return { files: [], source: `git diff --name-only ${range} failed: ${reason}` };
    }
    for (const file of parseChangedList(result.stdout)) files.add(file);
  }
  return { files: [...files].sort(), source: `git diff --name-only ${TRUNK_BRANCH}...HEAD + git diff --name-only HEAD` };
}

function readCeilings(configPath) {
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  } catch (error) {
    throw new Error(`cannot read the reach baseline ${configPath}: ${error.message}`);
  }
  for (const key of CEILING_KEYS) {
    if (typeof raw[key] !== 'number' || !Number.isFinite(raw[key])) {
      throw new Error(`${configPath} must carry a numeric "${key}" (got ${JSON.stringify(raw[key])})`);
    }
  }
  return raw;
}

function ceilingLine(name, value, ceiling) {
  const mark = value > ceiling ? 'OVER' : 'ok';
  return `[test-reach-lint] ${name} ${value} (ceiling ${ceiling}) ${mark}`;
}

function reportLines(result, ceilings, churn, churnError, graphNote) {
  const lines = [
    graphNote,
    ceilingLine('hubFilesOver25Pct', result.hubFilesOver25Pct, ceilings.hubFilesOver25Pct),
    result.dbInGraph
      ? ceilingLine('dbForwardClosure', result.dbForwardClosure, ceilings.dbForwardClosure)
      : `[test-reach-lint] db.js not in the import graph: ${result.dbFile}`,
    ceilingLine('largestCycle', result.largestCycle, ceilings.largestCycle),
    `[test-reach-lint] ${result.testFiles} test file(s) of the graph`,
    `[test-reach-lint] top ${TOP_N} by reach (tests that transitively import the file):`,
  ];
  const byReach = [...result.reachByFile].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).slice(0, TOP_N);
  byReach.forEach(([file, count], index) => {
    const pct = result.testFiles ? ((100 * count) / result.testFiles).toFixed(1) : '0.0';
    lines.push(`  ${index + 1}. ${file} reach=${count} (${pct}%)`);
  });
  lines.push(`[test-reach-lint] top ${TOP_N} by churn x reach (churn = commits in the last ${CHURN_DAYS} days):`);
  if (churnError) lines.push(`  churn unavailable: ${churnError}`);
  churnTimesReach(result, churn).slice(0, TOP_N).forEach((row, index) => {
    lines.push(`  ${index + 1}. ${row.file} churn=${row.churn} reach=${row.reach} churn*reach=${row.churnTimesReach}`);
  });
  return lines;
}

function main(argv = process.argv.slice(2)) {
  const report = argv.includes('--report');
  const configIndex = argv.indexOf('--config');
  const configArg = configIndex === -1 ? DEFAULT_CONFIG : argv[configIndex + 1];
  if (!configArg) {
    process.stderr.write('[test-reach-lint] --config needs a path\n');
    process.exitCode = 1;
    return;
  }
  const changedIndex = argv.indexOf('--changed-from');
  const changedFrom = changedIndex === -1 ? null : argv[changedIndex + 1];
  if (changedIndex !== -1 && !changedFrom) {
    process.stderr.write('[test-reach-lint] --changed-from needs a path\n');
    process.exitCode = 1;
    return;
  }
  const configPath = path.resolve(REPO_ROOT, configArg);
  let ceilings;
  try {
    ceilings = readCeilings(configPath);
  } catch (error) {
    process.stderr.write(`[test-reach-lint] ${error.message}\n`);
    process.exitCode = 1;
    return;
  }

  const started = Date.now();
  const { graph, cacheHit, reparsed, fromCache } = graphLib.loadOrBuildGraph(REPO_ROOT, { roots: graphLib.DEFAULT_ROOTS });
  const result = computeReach(impactGraphAdapter(graph));
  const graphNote = `[test-reach-lint] graph ${graph.edges.size} node(s), ${cacheHit ? 'cache hit' : `reparsed ${reparsed} / cached ${fromCache}`}, loaded in ${Date.now() - started}ms`;

  if (report) {
    const { churn, error } = churnByFile(REPO_ROOT);
    for (const line of reportLines(result, ceilings, churn, error, graphNote)) process.stdout.write(`${line}\n`);
    process.exitCode = 0;
    return;
  }

  // The changed set is resolved HERE, on the CLI path only: checkCeilings stays pure data-in,
  // lines-out, so a fixture test can drive the failure list without a repository or a git call.
  // Only a closure over its ceiling reads the list, so a passing run spends no git call on it.
  const closureOver = result.dbInGraph && result.dbForwardClosure > ceilings.dbForwardClosure;
  const changed = closureOver ? resolveChangedFiles(changedFrom) : { files: [], source: '' };
  const { ok, failures } = checkCeilings(result, ceilings, { changedFiles: changed.files, changedSource: changed.source });
  if (!ok) {
    // Order: the delta + offending files (the failures above), then the cheap edge-cut
    // remedy, then the isolated-commit sentence LAST as the escape hatch. The remedy is about an exceeded
    // CEILING, so the unparsed-db.js hard failure (which is not a ceiling breach) does not print it.
    const ceilingExceeded = result.dbInGraph
      && (result.hubFilesOver25Pct > ceilings.hubFilesOver25Pct
        || result.dbForwardClosure > ceilings.dbForwardClosure
        || result.largestCycle > ceilings.largestCycle);
    process.stderr.write(`${graphNote}\n`);
    for (const failure of failures) process.stderr.write(`[test-reach-lint] ${failure}\n`);
    if (ceilingExceeded) process.stderr.write(`${REMEDY_LINE}\n`);
    process.stderr.write(`[test-reach-lint] failed: ${configPath} records a ceiling that a structural number now exceeds; the ceiling moves only in an isolated ledger commit\n`);
    process.exitCode = 1;
    return;
  }
  process.stdout.write(`${graphNote}\n`);
  process.stdout.write(`${ceilingLine('hubFilesOver25Pct', result.hubFilesOver25Pct, ceilings.hubFilesOver25Pct)}\n`);
  process.stdout.write(`${ceilingLine('dbForwardClosure', result.dbForwardClosure, ceilings.dbForwardClosure)}\n`);
  process.stdout.write(`${ceilingLine('largestCycle', result.largestCycle, ceilings.largestCycle)}\n`);
  process.stdout.write('[test-reach-lint] ok\n');
}

if (require.main === module) main();

module.exports = {
  DB_FILE,
  TEST_FILE_RE,
  HUB_SHARE,
  TOP_N,
  CHURN_DAYS,
  FAILURE_LIST_CAP,
  impactGraphAdapter,
  graphOut,
  graphNodes,
  reverseReach,
  forwardClosure,
  largestStronglyConnectedComponent,
  splitFamilyRootOf,
  buildCanonicalFile,
  foldClosureByFamily,
  computeReach,
  checkCeilings,
  closureFailureLines,
  parseChangedList,
  resolveChangedFiles,
  churnByFile,
  churnTimesReach,
  readCeilings,
  reportLines,
  main,
};

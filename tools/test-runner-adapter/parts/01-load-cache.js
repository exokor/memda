'use strict';
const S = require('../state');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// File ORDERING, moved here verbatim out of tools/test-process-launcher.js (which is
// frozen at its size ceiling and keeps only a thin require + call site). Same
// rationale as the bundling helpers below: which files run, and in what order, is
// one concern. `partitionRunFirst` is the new stable "run first" partition applied
// right after the LPT sort -- pure ordering input, it never decides what runs.
function relativeFile(rootDir, file) {
  return path.relative(rootDir, file).split(path.sep).join('/');
}

// Longest-first (LPT) scheduling. `durationsByFile`
// is a Map<relFile, durationMs> (or a plain object of the same shape, or of the raw
// `{durationMs, ...}` timing-ledger entries -- either is accepted) built from the last
// recorded run; a file with no recorded duration sorts first (+Infinity), and ties fall
// back to alphabetical. Packing the critical path first shortens the tail of a concurrent
// run more than packing it last or leaving it unordered.
function durationLookup(durationsByFile) {
  if (!durationsByFile) return () => undefined;
  const map = durationsByFile instanceof Map ? durationsByFile : new Map(Object.entries(durationsByFile));
  return (relFile) => {
    const entry = map.get(relFile);
    if (entry === undefined || entry === null) return undefined;
    return typeof entry === 'object' ? entry.durationMs : entry;
  };
}

// A file with NO recorded duration used to sort first (+Infinity) --
// packing every never-measured file at the head of the queue front-loads the
// entire "unknown" cohort onto the worker pool at once instead of spreading it
// across the run the way a typical-duration file would. Sorting an unmeasured
// file at the TIER MEDIAN of this call's own recorded durations (computed once
// per call, not per file) approximates its likely cost without the historical
// distortion; with nothing recorded at all, order falls back to alphabetical.
function medianOf(values) {
  if (!values.length) return undefined;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function orderFilesLongestFirst(files, rootDir, durationsByFile, { unknownMs } = {}) {
  const lookup = durationLookup(durationsByFile);
  // A bundle entry (`{ bundle: { id, files } }`) has no `.file` of its own --
  // it is keyed by a synthetic `__bundle__/<id>` identity for sort purposes (its
  // real per-member durations are already LPT-packed by planBundles before this
  // ever runs, so an approximate ordering here is sufficient).
  const relOf = (fileSpec) => {
    if (typeof fileSpec !== 'string' && fileSpec.bundle) return `__bundle__/${fileSpec.bundle.id}`;
    return relativeFile(rootDir, path.resolve(rootDir, typeof fileSpec === 'string' ? fileSpec : fileSpec.file));
  };
  const rels = files.map(relOf);
  const knownDurations = rels.map((rel) => lookup(rel)).filter((value) => typeof value === 'number');
  const resolvedUnknownMs = unknownMs !== undefined ? unknownMs : medianOf(knownDurations);
  return [...files].sort((a, b) => {
    const relA = relOf(a);
    const relB = relOf(b);
    const durationA = lookup(relA);
    const durationB = lookup(relB);
    const valueA = typeof durationA === 'number' ? durationA : resolvedUnknownMs;
    const valueB = typeof durationB === 'number' ? durationB : resolvedUnknownMs;
    if (typeof valueA !== 'number' && typeof valueB !== 'number') return relA.localeCompare(relB);
    if (typeof valueA !== 'number') return 1;
    if (typeof valueB !== 'number') return -1;
    return (valueB - valueA) || relA.localeCompare(relB);
  });
}

// Every spec's own relative file key(s), in the SAME project-root-relative
// form orderFilesLongestFirst sorts by. A plain spec (string or `{file}`) yields one
// key; a bundle entry yields EVERY member's key, so "a bundle containing any first
// file goes first" falls out of one rule.
function runFirstKeys(fileSpec, rootDir) {
  if (typeof fileSpec !== 'string' && fileSpec && fileSpec.bundle) {
    return (fileSpec.bundle.files || []).map((rel) => relativeFile(rootDir, path.resolve(rootDir, rel)));
  }
  const raw = typeof fileSpec === 'string' ? fileSpec : fileSpec.file;
  return [relativeFile(rootDir, path.resolve(rootDir, raw))];
}

function runFirstPermutationError(original, output) {
  const size = (value) => (Array.isArray(value) ? value.length : 'n/a');
  const error = new Error(
    `partitionRunFirst output is not a permutation of its input (${size(original)} in, ${size(output)} out)`,
  );
  error.code = 'RUN_FIRST_NOT_A_PERMUTATION';
  return error;
}

// The permutation guard partitionRunFirst runs on EVERY call: a file is never
// silently dropped or duplicated -- a bug in the partition surfaces as a coded throw
// here, not as a test that quietly never ran. Exported so its own failure path is
// directly testable.
function assertRunFirstPermutation(original, output) {
  if (!Array.isArray(original) || !Array.isArray(output) || original.length !== output.length) {
    throw runFirstPermutationError(original, output);
  }
  const remaining = [...original];
  for (const spec of output) {
    const index = remaining.indexOf(spec);
    if (index === -1) throw runFirstPermutationError(original, output);
    remaining.splice(index, 1);
  }
}

// A STABLE "run first" partition applied right AFTER orderFilesLongestFirst.
// Specs matching `firstList` come first, IN `firstList` ORDER (so an impact-selected
// file ranks above a merely recently-failing one); every other spec keeps its existing
// (LPT) order. `firstList` entries are project-root-relative test paths in the
// launcher's own relative form. Names in firstList that match nothing in `files` are
// ignored. The output is ALWAYS a permutation of the input (asserted).
function partitionRunFirst(files, firstList, { rootDir = '' } = {}) {
  const remaining = [...files];
  const rank = new Map();
  if (Array.isArray(firstList)) {
    for (const name of firstList) {
      const key = String(name);
      if (!rank.has(key)) rank.set(key, rank.size);
    }
  }
  const rankOf = (spec) => {
    let best = Infinity;
    for (const key of runFirstKeys(spec, rootDir)) {
      const at = rank.get(key);
      if (at !== undefined && at < best) best = at;
    }
    return best;
  };
  const firstPart = [];
  const restPart = [];
  remaining.forEach((spec, order) => {
    const at = rankOf(spec);
    if (at === Infinity) restPart.push(spec);
    else firstPart.push({ spec, at, order });
  });
  firstPart.sort((a, b) => (a.at - b.at) || (a.order - b.order));
  const output = [...firstPart.map((row) => row.spec), ...restPart];
  assertRunFirstPermutation(remaining, output);
  return output;
}

// The ONE ordering call a suite makes. LPT (longest-first) scheduling first,
// then the stable run-first partition on top of it -- so the change-impacted and
// recently-failing files lead the lane while everything else keeps the LPT order that
// already packed the critical path first.
//
//   files          the suite's own spec list (strings or `{ file }` / `{ bundle }`)
//   durationsByFile  `tests/.timings.json`-shaped per-file durations (Map or object)
//   unknownMs      the explicit "no recorded duration" sort value (see orderFilesLongestFirst)
//   runFirstFiles  project-root-relative test paths to run FIRST, in this order -- the
//                  runner's normalized `--run-first-file` list. Absent/empty (or a
//                  name that matches no file in `files`) leaves the LPT order
//                  untouched, so every existing run that does not pass the option
//                  behaves exactly as before. Pure ORDERING input: partitionRunFirst
//                  asserts its output is a permutation, so no file is ever dropped --
//                  the list decides order only, never what runs.
function orderFilesForRun(files, rootDir, durationsByFile, { unknownMs, runFirstFiles } = {}) {
  return partitionRunFirst(
    orderFilesLongestFirst(files, rootDir, durationsByFile, { unknownMs }),
    runFirstFiles, { rootDir },
  );
}

function loadCacheGraph(repoRoot, projectRoot, specs) {
  const roots = [...S.graphLib.DEFAULT_ROOTS];
  // A bundle entry has no `.file` of its own; its members are the files this graph must cover.
  const files = specs.flatMap(spec => (spec.bundle ? (Array.isArray(spec.bundle.files) ? spec.bundle.files : []) : [spec.file]))
    .map(file => S.slash(path.relative(repoRoot, path.resolve(projectRoot, file))));
  const addParent = (file) => {
    if (!S.graphLib.JS_EXTENSIONS.includes(path.extname(file)) || file.split('/').includes('node_modules')) return false;
    const dir = S.slash(path.dirname(file));
    if (dir === '.' || dir === '..' || dir.startsWith('../') || path.isAbsolute(dir) || roots.some(root => dir === root || dir.startsWith(root + '/'))) return false;
    for (let index = roots.length - 1; index >= 0; index -= 1) if (roots[index].startsWith(dir + '/')) roots.splice(index, 1);
    roots.push(dir);
    return true;
  };
  files.forEach(addParent);
  for (;;) {
    const loaded = S.graphLib.loadOrBuildGraph(repoRoot, { roots });
    const graph = loaded.graph;
    graph.cacheSource = loaded.sourceAuthority;
    let expanded = false;
    for (const file of files) for (const member of S.digestLib.closureFor(graph, file)) {
      if (!loaded.sourceAuthority.records.has(member) && addParent(member)) expanded = true;
    }
    if (!expanded) return graph; // finite: each expansion adds a previously uncovered in-root directory
  }
}

function classificationLookupFile(projectRoot, file) {
  if (!projectRoot) return path.posix.normalize(S.slash(file));
  return S.slash(path.relative(projectRoot, path.resolve(projectRoot, file)));
}

// A bundle entry (`{ bundle: { id, files } }`) has no `.file` of its own --
// every member of a bundle is unit-tier by construction (planBundles only bundles
// unit-tier files), so it contributes 'unit' to the lane set directly.
// Use the same path-derived tier for lane receipts and per-file deadlines.
function inferLane(files, projectRoot) {
  const lanes = new Set(files.map((file) => {
    if (file && typeof file === 'object' && file.bundle) return 'unit';
    return S.tierForFile(S.projectFile(projectRoot, file));
  }));
  return lanes.size === 1 ? [...lanes][0] : 'mixed';
}

// Reservations include the test-runner wrapper and owned worker/process tree.
// These conservative estimates guide admission; measured RSS remains evidence,
// never a test verdict or a promise of an OS-enforced memory limit.
function resourceRequestFor(rel, groups) {
  const MiB = 1024 * 1024;
  if (/mcp-stdio-control-plane\.test\.js$/.test(rel)) return { cpuSlots: 4, memoryBytes: 3072 * MiB };
  if (groups.has('spawns-server')) return { cpuSlots: 2, memoryBytes: 1536 * MiB };
  if (groups.has('child-process')) return { cpuSlots: 2, memoryBytes: 1024 * MiB };
  return { cpuSlots: 1, memoryBytes: 512 * MiB };
}

function deriveFileSpec({
  project,
  projectRoot,
  file,
  groupsConfig = { groups: {}, membership: {} },
  attempts = 1,
  runLiveE2e = false,
  expectedSkips = [],
  networkAllowlist = [],
} = {}) {
  if (!S.PROJECTS.has(project)) throw new Error(`unknown test-runner project: ${project}`);
  const rel = S.projectFile(projectRoot, file);
  const groups = new Set(S.testGroupsLib.groupsForFile(groupsConfig, classificationLookupFile(projectRoot, file)));
  const resources = [];
  const isLiveE2e = runLiveE2e && rel.startsWith('tests-e2e/');
  // Every tests-slow/ file gets the mutually-exclusive
  // 'platform-service' resource class -- these are soak/GPU-pipeline/real-server
  // files whose wall-clock assertions must never run concurrently with each other
  // or with a live-e2e file.
  const isSlowTier = S.tierForFile(rel) === 'slow';

  // There is no per-file opt-in: a gate file whose verdict depends on elapsed time is fixed (fake
  // clock, condition wait, bounded work), never parked behind this host-wide exclusive token, which
  // slow-tier soaks hold for minutes.
  if (isLiveE2e || isSlowTier) {
    resources.push('platform-service');
  } else {
    if (groups.has('spawns-server')) resources.push('local-server');
    // A server test whose port is FIXED contends
    // on that one port number, so it also takes the 'fixed-port' resource (limit 1,
    // separate from local-server). Ephemeral-port server files (listen(0)) carry
    // local-server only and run at spawns-server's wider cap.
    if (groups.has('fixed-port')) resources.push('fixed-port');
    if (groups.has('real-sqlite') || groups.has('child-process') || groups.has('real-timers')) {
      resources.push('filesystem');
    }
    if (groups.has('real-sqlite')) resources.push(`sqlite-writer:${project}/${rel}`);
  }
  if (!resources.length) resources.push('pure');

  return {
    file,
    attempts,
    resources,
    resource: resourceRequestFor(rel, groups),
    networkClass: isLiveE2e ? 'platform-service' : 'local-only',
    networkAllowlist: isLiveE2e ? [...networkAllowlist] : [],
    // A fixed-port file is port-bearing even when its
    // only port-bearing class is 'fixed-port', so it always leases a broker port slot.
    portCount: resources.includes('local-server') || resources.includes('fixed-port') ? 1 : 0,
    expectedSkips: [...expectedSkips],
    runLiveE2e: isLiveE2e,
  };
}

// Every project runner (CTM run-test-suite in-process, Memda run-hermetic's child, root
// with-test-slots) builds its HostSlotBroker in runProjectTestFiles, so this is where
// CTM_TEST_SLOT_BACKGROUND=1 marks the run as a background tenant (the broker then yields to every
// waiting foreground request). Exactly '1'; anything else adds no key, so the owner is unchanged.
function backgroundBrokerOwner(env = process.env) {
  return env.CTM_TEST_SLOT_BACKGROUND === '1' ? { background: true } : {};
}

// The ONE aggregated slot-wait row a landing run appends at settle, derived from what the
// broker already holds IN MEMORY (tools/test-slot-broker/init/02.js#slotWaitAggregate) -- the wait clock
// the acquire loop runs and the poll counters it kept -- never from parsing a log. Every field is
// additive; nothing that reads today's metrics changes shape. `role` is the role the run's own rows
// carried, so a `role session` regression is visible in the
// queue's data rather than only in a wait line.
const SLOT_WAIT_EVENT = 'slot_wait';
function slotWaitMetricRow({ aggregate, role, jobId, runId, at }) {
  const a = aggregate || {};
  const num = (value) => (Number.isFinite(value) ? value : 0);
  return {
    contract: 2, event: SLOT_WAIT_EVENT,
    role: role ?? (a.role ?? null),
    acquisitions: num(a.acquisitions), totalWaitMs: num(a.totalWaitMs), maxWaitMs: num(a.maxWaitMs),
    fullPolls: num(a.fullPolls), idleGatedPolls: num(a.idleGatedPolls),
    // The same row, ONE additive field. `yieldRefusals` is how many acquisitions THIS run
    // had refused by the background-residency cap (tools/test-broker-context.js#backgroundYieldPass ->
    // tools/test-slot-broker/init/02.js#_acquireGlobal). It is what separates "the verify's wait got
    // shorter because the row order changed" from "the verify's wait got shorter because a nightly
    // yielded": the after-side p50/p90 is read from `totalWaitMs`/`maxWaitMs` here and
    // attributed by this count, with no separate metric stream. Additive and 0 for every non-background
    // run, so a reader that ignores it is unaffected (the row's shape is otherwise unchanged).
    yieldRefusals: num(a.yieldRefusals),
    jobId: jobId ?? null, runId: runId ?? null, at: at || new Date().toISOString(),
  };
}

// Append the aggregate as exactly ONE row, through the same landing metrics writer every other landing
// metric uses (`queue.appendMetric(root, row)`). OFF the hot path by construction: called once when the
// run settles, never per poll or per slot. Fail-soft -- an unresolvable landing root or an unwritable
// store loses a measurement, never a run. `root` is injectable so a test drives the real writer against
// a private store; production resolves it from the run's own repository (`state.landingDir`).
function appendSlotWaitMetric({ aggregate, role, jobId, runId, root, repoRoot = process.cwd(), now = Date.now(), queueLib, stateLib }) {
  try {
    const state = stateLib || require('../../../packages/ctm/lib/landing/state');
    const queue = queueLib || require('../../../packages/ctm/lib/landing/queue');
    return queue.appendMetric(root || state.landingDir(repoRoot), slotWaitMetricRow({ aggregate, role, jobId, runId, at: new Date(now).toISOString() }));
  } catch {
    /* expected: a landing metric is measurement, never a verdict -- an unwritable store loses one row */
    return null;
  }
}

function annotateCacheEligibility(fileSpecs, options) {
  for (const fileSpec of fileSpecs) {
    if (fileSpec.bundle) {
      // A bundle entry runs only `pure` members (planBundles), so ['pure'] is exactly the resource vector a
      // single-file run of each member carries.
      const resources = fileSpec.resources || ['pure'];
      const members = {};
      for (const rel of Array.isArray(fileSpec.bundle.files) ? fileSpec.bundle.files : []) {
        members[rel] = S.cacheDescriptorFor(rel, resources, options);
      }
      fileSpec.cache = { members };
      continue;
    }
    fileSpec.cache = S.cacheDescriptorFor(fileSpec.file, fileSpec.resources || [], options);
  }
}

// Picks the unit-tier files eligible to run inside
// a shared bundle child (tools/test-bundle-entry.js) instead of their own `node
// --test` process, and LPT-packs them into `bundleCount` bundles. A file is
// eligible only when it is unit-tier (excludes tests/rendering/**, which
// tierForFile already classifies as 'e2e'), belongs to neither the
// `process-global` nor `ws-router-singleton` classifier group, resolves to the
// single resource class `pure` (no spawns-server/real-sqlite/child-process/
// real-timers membership), and carries no quarantine entry -- every other file
// stays a `single` (the unchanged, unbundled path).
function bundleResourcesFor(groups) {
  const resources = [];
  if (groups.has('spawns-server')) resources.push('local-server');
  // A fixed-port file is never `pure`, so it is never packed into a
  // shared unit bundle child (planBundles requires the single `pure` class). Its
  // fixed port must not be shared with a sibling bundle member.
  if (groups.has('fixed-port')) resources.push('fixed-port');
  if (groups.has('real-sqlite') || groups.has('child-process') || groups.has('real-timers')) resources.push('filesystem');
  if (groups.has('real-sqlite')) resources.push('sqlite-writer');
  return resources.length ? resources : ['pure'];
}

function medianOfDurations(values) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function planBundles(files, {
  timings = {},
  bundleCount = 1,
  groupsConfig = { groups: {}, membership: {} },
  tierMedianMs,
  quarantinedFiles = new Set(),
  planPath,
  projectDir,
  changedTestFiles = changedTestFilesForProject(planPath, projectDir),
  maxBundleMembers = 32,
  // Heuristic calibration: a large pure bundle measured hundreds of MiB RSS.
  // Reserve one Node process baseline plus a small per-member increment; this
  // is admission headroom, never a measurement or verdict.
  maxBundleMemoryBytes = 512 * 1024 * 1024,
  bundleBaseMemoryBytes = 128 * 1024 * 1024,
  pureFileMemoryBytes = 8 * 1024 * 1024,
} = {}) {
  const eligible = [];
  const singles = [];
  for (const file of files) {
    const rel = S.slash(file);
    if (S.tierForFile(rel) !== 'unit') { singles.push(file); continue; }
    const groups = new Set(S.testGroupsLib.groupsForFile(groupsConfig, rel));
    if (groups.has('process-global') || groups.has('ws-router-singleton')) { singles.push(file); continue; }
    if (quarantinedFiles.has(rel)) { singles.push(file); continue; }
    // A changed test file runs on its own, never inside a bundle.
    if (changedTestFiles.has(rel)) { singles.push(file); continue; }
    const resources = bundleResourcesFor(groups);
    if (resources.length !== 1 || resources[0] !== 'pure') { singles.push(file); continue; }
    eligible.push(rel);
  }
  const bucketCount = Math.max(0, Math.min(Math.trunc(bundleCount) || 0, eligible.length));
  if (!eligible.length || bucketCount < 1) {
    return { bundles: [], singles: [...singles, ...eligible] };
  }
  // With NO recorded durations at all (a fresh checkout, or the pre-commit
  // snapshot -- tests/.timings.json is gitignored) the median is undefined and
  // every file would score NaN, which LPT packs into ONE bundle of the whole tier
  // (observed: a very large file count in one child -> bundle timeout). Fall back to 1 ms so
  // unknown files pack by count, round-robin.
  const recorded = eligible.map((rel) => timings[rel]?.durationMs).filter((ms) => typeof ms === 'number' && ms >= 0);
  const median = tierMedianMs !== undefined && Number.isFinite(tierMedianMs)
    ? tierMedianMs
    : (recorded.length ? medianOfDurations(recorded) : 1);
  const durations = eligible
    .map((rel) => ({ rel, ms: typeof timings[rel]?.durationMs === 'number' && timings[rel].durationMs >= 0 ? timings[rel].durationMs : median }))
    .sort((a, b) => (b.ms - a.ms) || a.rel.localeCompare(b.rel));
  const memberCap = Math.max(1, Math.trunc(maxBundleMembers) || 32);
  const baseMemory = Math.max(0, Number(bundleBaseMemoryBytes) || (128 * 1024 * 1024));
  const memoryCap = Math.max(baseMemory + pureFileMemoryBytes, Number(maxBundleMemoryBytes) || (512 * 1024 * 1024));
  const buckets = Array.from({ length: bucketCount }, () => ({ total: 0, memoryBytes: 0, files: [] }));
  for (const { rel, ms } of durations) {
    const candidates = buckets.filter((bucket) => bucket.files.length < memberCap && baseMemory + bucket.memoryBytes + pureFileMemoryBytes <= memoryCap);
    // A file is never dropped: when the requested bundle count cannot fit all
    // eligible members, append a deterministic overflow bucket.
    const target = candidates.length ? candidates.reduce((best, bucket) => bucket.total < best.total ? bucket : best)
      : { total: 0, memoryBytes: 0, files: [] };
    if (!candidates.length) buckets.push(target);
    target.files.push(rel);
    target.total += ms;
    target.memoryBytes += pureFileMemoryBytes;
  }
  // A bucket with a single member is not a bundle: run it as a plain single so it
  // keeps the unit file timeout instead of the 300 s bundle budget (observed: the
  // one 13 s file that LPT isolates into its own bucket).
  const singletonMembers = buckets.filter((bucket) => bucket.files.length === 1).map((bucket) => bucket.files[0]);
  const bundles = buckets
    .filter((bucket) => bucket.files.length > 1)
    .map((bucket, index) => ({ id: `unit-bundle-${index}`, files: bucket.files }));
  return { bundles, singles: [...singles, ...singletonMembers] };
}

// Turns a unit-tier file list into the launcher's file specs: bundle entries for
// the hermetic subset plus plain singles. Both project runners call this for
// --tier unit (a data-path decision, no flag); every other selection stays single.
function buildUnitBundleEntries(files, { timings = {}, groupsConfig, quarantinedFiles = new Set(), planPath, projectDir, bundleCount, maxBundleMembers, maxBundleMemoryBytes }) {
  const { bundles, singles } = planBundles(files, { timings, bundleCount, groupsConfig, quarantinedFiles, planPath, projectDir, maxBundleMembers, maxBundleMemoryBytes });
  if (!bundles.length) return files;
  return [...bundles.map((bundle) => ({ bundle, resources: ['pure'], resource: { cpuSlots: 1, memoryBytes: Math.min(512 * 1024 * 1024, 128 * 1024 * 1024 + bundle.files.length * 8 * 1024 * 1024) }, fileTimeoutMs: 300_000 })), ...singles];
}

function legacyAttemptVerdict(attempt = {}, { mode = 'development' } = {}) {
  const records = Array.isArray(attempt.records) ? attempt.records : [];
  // Whole-file quarantine honour: classifyAttempt accepts a
  // `(file)` row (or, for an exit-hang attempt, `(exit-hang)`) as an excuse for
  // EVERY file-level FAIL class -- a timeout kill, an exit-hang, a crash, no TAP
  // records, an unattributable stream, or a nonzero exit. Those excused rows carry
  // `excusedBy`, and an attempt whose only quarantine rows are excused ones is
  // exactly the case classifyAttempt accepts (a genuine unquarantined `failed`
  // record can never coexist with one -- the `(file)` row captures it). Mirror it
  // here so the shadow path agrees; release mode still forbids acceptance.
  if ((attempt.quarantined || []).some((row) => row && row.excusedBy)) return mode === 'release' ? 'FAIL' : 'QUARANTINED';
  // Exit-hang: a postTestStall attempt must stay FAIL in both
  // the explicit and legacy verdict paths -- a test that never finished its own
  // plan is not proof of completion, no matter how many prior records were `ok`.
  if (attempt.timedOut || attempt.postTestStall || attempt.cancelled || attempt.outputTruncated || !records.length) return 'FAIL';
  if ((attempt.failed || []).length) return 'FAIL';
  // Real receipts carry final full-output authority; their retained tails may
  // no longer contain the plan/early records. Bundle members carry their own
  // derived completion, rather than a whole process footer in blockText.
  const finalAttribution = Object.hasOwn(attempt, 'tapAttribution')
    ? attempt.tapAttribution
    : (attempt.bundle && attempt.terminalSummaryComplete === true ? null
      : S.classifyHarnessAttribution(`${attempt.stdout || ''}${attempt.stderr || ''}`));
  if (finalAttribution !== null || attempt.terminalSummaryComplete === false) return 'FAIL';
  // Nightly full-tier green: release mode forbids quarantine acceptance,
  // exactly like the launcher's explicit verdict (tools/test-process-launcher.js
  // classifyAttempt) -- the legacy shadow path mirrors it so the two agree.
  if ((attempt.quarantined || []).length) return mode === 'release' ? 'FAIL' : 'QUARANTINED';
  const completeTerminalOutput = attempt.terminalSummaryComplete ?? S.hasCompleteTapSummary(`${attempt.stdout || ''}${attempt.stderr || ''}`);
  if (attempt.exitCode !== 0 && !(attempt.terminalExitStall && completeTerminalOutput)) return 'FAIL';
  if (records.every((row) => row.skip)) return 'SKIPPED';
  return 'PASS';
}

function shadowCompareAttemptVerdict(attempt = {}, { mode = 'development' } = {}) {
  // A CACHED attempt is a synthetic row with no `records` (no spawn
  // ever ran) -- legacyAttemptVerdict's `!records.length` branch would call that
  // FAIL, which is exactly the "printed as PASS/wrong verdict" failure mode this
  // shadow check exists to catch for a REAL attempt. A cache hit is its own
  // verdict path (tools/test-process-launcher.js's pre-check), not one the legacy
  // TAP-derived function was ever meant to judge.
  if (attempt.cached) return { ok: true, explicit: 'CACHED', legacy: 'CACHED' };
  const explicit = String(attempt.verdict || 'FAIL');
  const legacy = legacyAttemptVerdict(attempt, { mode });
  return { ok: explicit === legacy, explicit, legacy };
}

function readJsonIfPresent(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}

function writeJsonAtomic(target, value) {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const temp = `${target}.${process.pid}.tmp`;
  fs.writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`);
  fs.renameSync(temp, target);
}

function resolveTree(repoRoot) {
  try {
    return S.execFileSync('git', ['rev-parse', 'HEAD^{tree}'], {
      cwd: repoRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    throw new Error(`cannot resolve source tree for test result from ${repoRoot}`);
  }
}

function gatePreflightError() {
  const error = new Error('gate invocation preflight is invalid');
  error.code = 'TEST_GATE_EVIDENCE_INVALID';
  error.exitCode = 3;
  return error;
}

// The run's tree (already resolved for the receipt), the real checkout's
// basename, and the persisted plan's disposition for a file, stamped on every
// flake-store record. A pre-commit snapshot worktree links only tests/.results
// back to the invoking checkout, so that symlink names the real checkout.
function realCheckoutName(repoRoot, projectRoot) {
  try {
    const rel = path.relative(repoRoot, projectRoot);
    const results = fs.realpathSync(path.join(projectRoot, 'tests', '.results'));
    if (results !== path.join(fs.realpathSync(projectRoot), 'tests', '.results')) {
      const depth = 2 + (rel ? rel.split(path.sep).length : 0);
      return path.basename(path.resolve(results, ...Array(depth).fill('..')));
    }
  } catch {
    /* expected: no tests/.results (fixture root, first run) -- the checkout is repoRoot itself */
  }
  return path.basename(repoRoot);
}

// Repo-relative paths of the files the plan's CHANGED WINDOW adds or edits
// (a deleted path has no test to run). Empty without a plan.
//
// The window is the plan's
// `strictChanges` when the planner wrote one -- the diff from the STRICT base (the previous verify's
// tip), not from the plan base (the last validated commit V, which a fence that keeps holding ages
// without bound). Selection still reads `changes`; only this reader -- the `changedTest` marker and
// the bundle exclusion -- is strict, so a test edited since V but already verified in an earlier
// train gets the ordinary rerun back. An EMPTY array is a real answer ("nothing changed in this
// train") and is never confused with "no strict window was planned".
function changedPathsFromPlan(planPath) {
  const plan = planPath ? readJsonIfPresent(planPath, null) : null;
  const list = Array.isArray(plan?.strictChanges) ? plan.strictChanges : (Array.isArray(plan?.changes) ? plan.changes : []);
  const paths = new Set();
  for (const change of list) {
    if (change && typeof change.to === 'string') paths.add(S.slash(change.to));
  }
  return paths;
}

// The changed test files of one project, project-relative -- what a runner hands
// to buildUnitBundleEntries/planBundles so they are never bundled.
function changedTestFilesForProject(planPath, projectDir) {
  const prefix = `${projectDir}/`;
  return new Set([...changedPathsFromPlan(planPath)].filter((rel) => rel.startsWith(prefix)).map((rel) => rel.slice(prefix.length)));
}

function planDispositionsByRepoFile(planPath) {
  const plan = planPath ? readJsonIfPresent(planPath, null) : null;
  const map = new Map();
  for (const row of Array.isArray(plan?.dispositions) ? plan.dispositions : []) {
    if (row && typeof row.file === 'string') map.set(row.file, row.disposition ?? null);
  }
  return map;
}

// failureText normalisation -- a numeric literal (line numbers,
// pids, byte counts, timings) never distinguishes "the same recurring flake" from
// "a fresh incident", so digits collapse to 'N'; an os.tmpdir() path is per-run
// unique by construction, so it collapses to '<tmp>'. Order matters: the tmpdir
// swap must run BEFORE the digit swap, or a tmp path containing digits (the common
// case: mkdtemp suffixes) would already be digit-mangled and no longer match.
function normalizeFailureText(text) {
  let out = String(text || '');
  const tmp = os.tmpdir();
  if (tmp) out = out.split(tmp).join('<tmp>');
  out = out.replace(/\d+/g, 'N');
  return out.slice(0, 240);
}

function failureTextFor(attempt, testName) {
  if (attempt?.timedOut) return normalizeFailureText(`killed after ${attempt.fileTimeoutMs}ms (timeout)`);
  const output = attempt?.failureOutput || `${attempt?.stdout || ''}${attempt?.stderr || ''}`;
  const extracted = S.extractFailureMessage(output, testName);
  return normalizeFailureText(extracted || testName);
}

// A TAP result the parser cannot attribute (no plan, count mismatch)
// or an attempt that never produced a TAP summary at all (killed on timeout) is a
// HARNESS failure, never a genuine flaky event -- see tools/flaky-ledger-lib.js's
// harness rows in the flake store / tools/flaky-report.js for why conflating the two
// poisoned the ledger historically.
// A TIMED-OUT first attempt is deliberately NOT a harness failure: a file killed
// at the tier ceiling under load that then passes alone is the load-shaped flake
// the ledger exists to record (with concurrency + hostLoad1m). Treating it as a
// harness FAIL hid that signal and failed commits whenever the host was busy
// (observed on a loaded commit gate).
function classifyHarnessFailure(attempt) {
  // A post-test-stall kill (the exit-hang instrumentation) is the same
  // shape: the HARNESS terminated a child it had been watching, so the missing
  // plan is explained and the rerun outcome is real evidence (kind 'exit-hang').
  if (attempt?.timedOut || attempt?.postTestStall) return null;
  // A bundle-attributed synthetic "attempt 1" (tools/test-process-launcher.js's
  // _runBundleFile) is never itself classified as an unattributable single-file
  // harness failure -- that classification is already done at the bundle level
  // (bundlePlanValid / bundle-no-plan / bundle-timeout), with its OWN dedicated
  // harness store row (see the `bundleHarnessEvents` handling below). Reusing this
  // single-file classifier against the bundle's raw multi-file TAP output would
  // always read as unattributable and force every member's verdict back to FAIL
  // even when its real (attempt 2) single rerun passed.
  if (attempt?.bundle) return null;
  return Object.hasOwn(attempt || {}, 'tapAttribution') ? attempt.tapAttribution
    : S.classifyHarnessAttribution(`${attempt?.stdout || ''}${attempt?.stderr || ''}`);
}

// A group with ZERO membership globs mapping to it (e.g. `real-timers`,
// dropped its last member) must not silently cap concurrency via a stale
// config entry -- ignore it entirely rather than let an empty group's maxConcurrent
// win the Math.min() below.
function groupHasMembers(groupsConfig, name) {
  const membership = groupsConfig.membership || {};
  return Object.values(membership).some((names) => Array.isArray(names) && names.includes(name));
}

function groupLimit(groupsConfig, names, fallback) {
  const values = names
    .filter((name) => groupHasMembers(groupsConfig, name))
    .map((name) => groupsConfig.groups?.[name]?.maxConcurrent)
    .filter((value) => Number.isSafeInteger(value) && value > 0);
  return values.length ? Math.min(...values) : fallback;
}

function defaultPath(projectRoot, env, envName, suffix) {
  const configured = env[envName];
  return configured ? path.resolve(projectRoot, configured) : path.join(projectRoot, suffix);
}

// The streak store the gate's runner writes. An explicit `_PATH` env wins (one caller
// isolating one run); else a shared landing-root `_DIR` env (`CTM_TEST_QUARANTINE_STREAKS_DIR`, set by the
// gate) splits the store PER PROJECT so a tally survives the throwaway train worktree; else the historical
// checkout-local `tests/.quarantine-streaks.json`. `projectRoot === repoRoot` (the root tier) maps to the
// helper's `root/` bucket, never a collision with a project directory.
function streaksStorePath(projectRoot, repoRoot, env, envName, dirEnvName, suffix) {
  const configured = env[envName];
  if (configured) return path.resolve(projectRoot, configured);
  const dir = env[dirEnvName];
  if (dir) {
    const rel = repoRoot ? S.slash(path.relative(repoRoot, projectRoot)) : '';
    return S.quarantineLib.persistentStreaksPath(path.resolve(dir), rel);
  }
  return path.join(projectRoot, suffix);
}

// A staged pre-commit worktree links only tests/.results to the invoking
// checkout. Canonicalize exactly that immediate symlink parent before emitting a
// receipt or locating sibling output artifacts. Ordinary paths, including a
// symlink further up their tree, deliberately remain byte-for-byte unchanged.
function canonicalizeImmediateResultParent(resultPath) {
  const parent = path.dirname(resultPath);
  let stat;
  try {
    stat = fs.lstatSync(parent);
  } catch (error) {
    if (error?.code === 'ENOENT') return resultPath;
    throw error;
  }
  if (!stat.isSymbolicLink()) return resultPath;
  // A dangling receipt link is an infrastructure error, not a path to record
  // inside a disposable worktree. Let realpathSync surface it to the caller.
  return path.join(fs.realpathSync(parent), path.basename(resultPath));
}

function normalizeConcurrency(value) {
  const concurrency = Number(value);
  if (!Number.isSafeInteger(concurrency) || concurrency < 1) {
    throw new Error('test runner concurrency must be a positive integer');
  }
  return concurrency;
}

function attemptsFor({ project, mode, env, attempts }) {
  if (mode === 'release') return 1;
  if (attempts !== undefined) {
    const parsed = Number(attempts);
    if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > 3) throw new Error('test attempts must be an integer in [1, 3]');
    return parsed;
  }
  if (project === 'ctm') return env.CTM_TEST_RERUN_FAILED_ONCE === '0' ? 1 : 2;
  const parsed = Number(env.MEMDA_TEST_FILE_ATTEMPTS || 2);
  return Number.isSafeInteger(parsed) ? Math.max(1, Math.min(3, parsed)) : 2;
}

// The one line format for an exitHang attempt, shared by the FLAKY evidence
// line and the FAIL section below -- named findings (which handle, how long,
// how loaded the host was, where the report landed) instead of a bare kill.
function exitHangDetail(attempt) {
  const load = attempt.hostLoad || {};
  const na = (value) => (value === undefined || value === null ? 'n/a' : value);
  const reports = Array.isArray(attempt.diagnosticReports) && attempt.diagnosticReports.length
    ? attempt.diagnosticReports.join(', ')
    : 'none';
  // A FILE-TIMEOUT kill with every record so far passing is classified exitHang too, but it is not a
  // hang: the file was still running when its tier budget (60/300/900 s) ran out. Say so, so a slow
  // file under load is not chased as a leaked handle (a tests/ tier kill
  // read EXIT-HANG). Only a post-test stall -- records done, process never exited -- is EXIT-HANG.
  const head = attempt.timedOut && !attempt.postTestStall
    ? `TIER TIMEOUT at ${Number.isFinite(attempt.fileTimeoutMs) ? Math.round(attempt.fileTimeoutMs / 1000) : 'n/a'} s — the file was still running; `
      + `the ${attempt.records.length} TAP record(s) so far all passed (not a hang: split the file or move it to a slower tier) `
    : `EXIT-HANG — all ${attempt.records.length} TAP records passed but the process never printed its plan `;
  return head
    // idle/foreign appended right after the
    // loadavg span -- the same truthful-load fields the gate's own phase lines
    // now carry.
    + `(stalled ${attempt.durationMs} ms; loadavg ${na(load.startLoadavg1)} → ${na(load.endLoadavg1)} on ${na(load.availableParallelism)} cores, `
    + `idle ${na(attempt.hostIdleCores)} cores, foreign ${na(attempt.foreignTestProcs)}); `
    + `diagnostic report(s): ${reports}`;
}

// The deepest non-node process in the child's group at kill time (what the test
// child was stuck waiting on), else the test child itself. '' when no tree.
function stuckChildLine(attempt) {
  const rows = Array.isArray(attempt.processTreeAtKill) ? attempt.processTreeAtKill : [];
  if (!rows.length) return '';
  const byPid = new Map(rows.map((row) => [row.pid, row]));
  const depthOf = (row) => {
    let depth = 0;
    for (let cur = row; cur && byPid.has(cur.ppid) && depth < rows.length; cur = byPid.get(cur.ppid)) depth += 1;
    return depth;
  };
  const isNode = (row) => /(^|\/)node(\s|$)/.test(row.command);
  const other = rows.filter((row) => !isNode(row) && !/(^|\/)ps(\s|$)/.test(row.command))
    .sort((a, b) => depthOf(b) - depthOf(a))[0];
  if (other) return `  - stuck child: ${other.command} (pid ${other.pid}, ${other.etimeSec} s)\n`;
  const root = rows.find((row) => !byPid.has(row.ppid)) || rows[0];
  return `  - stuck child: test child pid ${root.pid} stat ${root.stat}\n`;
}

// Red attribution.
// Runs once per suite, AFTER the launcher returns and the final per-file
// verdicts are known (never inside the launcher), and only when the cache
// machinery is actually on for this run (graph + blobShaOf loaded -- the same
// condition annotateCacheEligibility ran under; --no-cache disables this too,
// since it disables that load). A git failure (no `main`, detached HEAD, not a
// repo) makes attribution a no-op: the FAIL rows are returned exactly as the
// launcher produced them, never widened, never exempted.
function gitOne(repoRoot, args) {
  const result = S.spawnSync('git', args, { cwd: repoRoot, encoding: 'utf8' });
  if (result.error || result.status !== 0) return null;
  return String(result.stdout || '').trim();
}

function attributeRedFailures(result, {
  fileSpecs,
  graph,
  blobShaOf,
  repoRoot,
  projectRoot,
  project,
  tierForFileFn = S.tierForFile,
  fileTimeoutFn,
  resultCache = S.resultCacheLib,
  digestLib: digestLibArg = S.digestLib,
  toolchainIdentity = S.ACTUAL_TOOLCHAIN_IDENTITY,
}) {
  const failures = result.tests.filter((row) => row.verdict === 'FAIL' && row.qualification?.ok !== false);
  if (!failures.length) return;

  // Base = `git merge-base HEAD main`; main = `main` only when it is
  // NOT an ancestor of HEAD (i.e. main is ahead of the merge base). If `main`
  // does not resolve at all, attribution is skipped silently.
  const mergeBaseSha = gitOne(repoRoot, ['merge-base', 'HEAD', 'main']);
  if (!mergeBaseSha) return;
  const ancestorCheck = S.spawnSync('git', ['merge-base', '--is-ancestor', 'main', 'HEAD'], { cwd: repoRoot });
  const mainIsAncestor = !ancestorCheck.error && ancestorCheck.status === 0;
  const mainSha = mainIsAncestor ? null : gitOne(repoRoot, ['rev-parse', 'main']);
  const mainAhead = Boolean(mainSha) && mainSha !== mergeBaseSha;

  let baseBlobShaOf;
  let mainBlobShaOf;
  try {
    baseBlobShaOf = digestLibArg.blobShaMapAt(repoRoot, mergeBaseSha);
    if (mainAhead) mainBlobShaOf = digestLibArg.blobShaMapAt(repoRoot, mainSha);
  } catch {
    return; // expected: ls-tree failure on a ref that no longer resolves -- skip silently
  }

  const specByRepoRel = new Map();
  for (const fileSpec of fileSpecs) {
    if (fileSpec.bundle) continue;
    const repoRel = S.slash(path.relative(repoRoot, path.resolve(projectRoot, fileSpec.file)));
    specByRepoRel.set(repoRel, fileSpec);
  }

  for (const testRow of failures) {
    const repoRel = S.slash(path.relative(repoRoot, path.resolve(projectRoot, testRow.file)));
    const fileSpec = specByRepoRel.get(repoRel);
    if (!fileSpec) continue; // expected: a bundle member -- out of scope, left unchanged
    if (!S.cacheSourceKnown(repoRel, { graph, blobShaOf, repoRoot, toolchainIdentity })) continue; // expected: unknown current execution/graph ownership cannot prove history
    // A blind digest (undeclared product-source read, or a stale declaration)
    // can neither prove nor disprove "same content": never attribute.
    if (S.undeclaredClosureReads(repoRel, graph, repoRoot).length) continue; // expected: annotation labels cannot authorize a content-blind digest
    const rel = S.projectFile(projectRoot, testRow.file);
    const tier = tierForFileFn(rel);
    const fileTimeoutMs = fileTimeoutFn(rel);
    const resourceClass = fileSpec.resources || [];

    // fileSpec.cache.digest is only ever
    // set when annotateCacheEligibility found NO empty file/closure/source-read blob sha
    // in the manifest (the unknown-blob gate) -- but the fallback below
    // (an ineligible row: quarantined/e2e/ledger-recent/a genuinely unknown
    // blob) has no such guarantee. An unknown blob makes the digest BLIND to
    // that path's real content, so two digests that happen to match only
    // because they are equally blind (an out-of-repo or gitignored input
    // unchanged between HEAD and the merge base) must never be read as "same
    // content" -- that would label a genuinely introduced failure
    // pre-existing. Skip attribution for this row entirely rather than trust
    // a content-blind digest either way.
    let headDigest;
    if (fileSpec.cache && fileSpec.cache.digest) {
      headDigest = fileSpec.cache.digest;
    } else {
      let headResult;
      try {
        headResult = digestLibArg.digestForTest(repoRel, {
          graph, rootDir: repoRoot, tier, fileTimeoutMs, resourceClass, component: project, blobShaOf,
        });
      } catch (error) {
        if (error && error.code === 'DECLARED_INPUT_NOT_FOUND') continue; // expected: a missing declaration retains FAIL without attribution
        throw error;
      }
      const headHasUnknownBlob = S.unknownCacheInputs(headResult.manifest);
      if (headHasUnknownBlob) continue; // expected: content-blind digest -- never attribute, never widen
      headDigest = headResult.digest;
    }

    let baseDigest;
    if (!S.closureSourceKnown(repoRel, graph, baseBlobShaOf)) continue; // expected: current parsed edges cannot prove different historical JS bytes
    try {
      const baseResult = digestLibArg.digestForTest(repoRel, {
        graph, rootDir: repoRoot, tier, fileTimeoutMs, resourceClass, component: project, blobShaOf: baseBlobShaOf,
      });
      if (S.unknownCacheInputs(baseResult.manifest)) continue; // expected: unknown historical inputs cannot prove pre-existing credit
      baseDigest = baseResult.digest;
    } catch (error) {
      if (error && error.code === 'DECLARED_INPUT_NOT_FOUND') continue; // expected: a declared input absent at the merge base -- not attributable
      throw error;
    }

    const sameDigest = headDigest === baseDigest;
    const baseHasFailRow = !sameDigest && resultCache.lookup(baseDigest)?.verdict === 'FAIL';
    const preExisting = sameDigest || baseHasFailRow;
    if (preExisting) {
      testRow.preExisting = { tree: mergeBaseSha, sameDigest };
    }

    if (mainAhead) {
      if (!S.closureSourceKnown(repoRel, graph, mainBlobShaOf)) continue; // expected: no fixed-on claim without historical graph authority
      let mainDigest = headDigest;
      try {
        const mainResult = digestLibArg.digestForTest(repoRel, {
          graph, rootDir: repoRoot, tier, fileTimeoutMs, resourceClass, component: project, blobShaOf: mainBlobShaOf,
        });
        if (S.unknownCacheInputs(mainResult.manifest)) continue; // expected: unknown main inputs cannot prove fixed-on credit
        mainDigest = mainResult.digest;
      } catch (error) {
        if (!error || error.code !== 'DECLARED_INPUT_NOT_FOUND') throw error;
        // expected: a declared input absent on main -- no fixedOn claim (mainDigest stays == headDigest)
      }
      if (mainDigest !== headDigest) {
        const mainHit = resultCache.lookup(mainDigest);
        if (mainHit && mainHit.verdict === 'PASS') {
          testRow.fixedOn = mainSha;
        }
      }
    }
  }
}

function printResult(project, result) {
  const label = project === 'ctm' ? 'test-suite' : 'run-hermetic';
  const evidenceWrite = project === 'memda'
    ? (value) => process.stderr.write(value)
    : (value) => process.stdout.write(value);
  for (const row of result.tests || []) {
    for (const attempt of row.attempts || []) {
      if (!attempt.terminalExitStall) continue;
      evidenceWrite(`[${label}] RECOVERED post-TAP exit stall after ${attempt.durationMs}ms: ${row.file}\n`);
    }
  }
  for (const line of result.quarantineExpired || []) evidenceWrite(`${line}\n`);
  if (result.quarantined.length) {
    evidenceWrite(`\n[${label}] QUARANTINED (${result.quarantined.length}), not hidden:\n`);
    for (const row of result.quarantined) {
      evidenceWrite(`  - ${row.file} :: ${row.test} (owner=${row.owner}, evidence=${row.evidence})\n`);
    }
  }
  for (const row of result.flaky) {
    const testName = row.test || '(file)';
    evidenceWrite(`[${label}] FLAKY (passed on isolated rerun): ${row.file} :: ${testName}\n`);
    if (row.recurring) evidenceWrite(`  - recurring ${row.recurring.count} in ${row.recurring.windowDays} d \u2014 not reached by this change\n`);
    const testRow = result.tests.find((candidate) => candidate.file === row.file);
    const first = testRow && testRow.attempts[0];
    if (first && first.exitHang) {
      evidenceWrite(`  - ${row.file}: ${exitHangDetail(first)}\n`);
      evidenceWrite(stuckChildLine(first));
    }
  }
  // The runner prints the count of starved rows beside FLAKY. Each
  // recovered-starved row gets its own evidence line (mirrors the FLAKY loop
  // above), plus one summary count so a human scanning suite output sees it
  // without hunting through per-file lines.
  for (const row of result.starved || []) {
    const testName = row.test || '(file)';
    const testRow = result.tests.find((candidate) => candidate.file === row.file);
    const first = testRow && testRow.attempts[0];
    const cpu = first ? Number(first.cpuSecondsAtKill).toFixed(1) : 'n/a';
    const budget = first && first.budgetMs ? (first.budgetMs / 1000).toFixed(1) : 'n/a';
    // The idle sample at the kill is part of the claim --
    // starvation is only attributed when the host itself was out of cores.
    const idle = first && Number(first.idleCoresAtKill) >= 0 ? Number(first.idleCoresAtKill).toFixed(1) : 'n/a';
    evidenceWrite(`[${label}] STARVED (passed on isolated rerun after host idle): ${row.file} :: ${testName} (got ${cpu}s of ${budget}s, host idle ${idle} cores at the kill)\n`);
  }
  if ((result.starved || []).length) {
    evidenceWrite(`[${label}] starved ${result.starved.length}\n`);
  }
  // Its own line, never inline in the VERDICT parenthetical -- the
  // pre-push hook greps `[test-gate] VERDICT: PASS`/`FAIL` verbatim, so adding a
  // token there risks breaking that match; a separate `cached: N` line (printed
  // only when N > 0) keeps that grep intact while still making cache hits visible.
  if (Number(result.cachedCount) > 0) {
    evidenceWrite(`[${label}] cached: ${result.cachedCount}\n`);
  }
  if (result.verdict === 'FAIL') {
    const failures = result.tests.filter((row) => row.verdict === 'FAIL');
    const failureWrite = project === 'ctm'
      ? (value) => process.stdout.write(value)
      : (value) => process.stderr.write(value);
    // One summary line, printed by the RUNNER
    // (never tools/test-gate.sh's own `[test-gate] VERDICT:` grep target). A row
    // with no `preExisting` field (attribution did not run, or `main` did not
    // resolve) counts as introduced -- unknown is introduced, never widened.
    const introduced = failures.filter((row) => !row.preExisting).length;
    const preExistingCount = failures.filter((row) => row.preExisting).length;
    const fixedRows = failures.filter((row) => row.fixedOn);
    let attributionLine = `[${label}] FAIL (introduced ${introduced}, pre-existing ${preExistingCount}`;
    if (fixedRows.length > 0) {
      attributionLine += ` — ${fixedRows.length} fixed on main at ${fixedRows[0].fixedOn.slice(0, 9)}: merge main first`;
    }
    attributionLine += ')\n';
    evidenceWrite(attributionLine);
    failureWrite(`\n[${label}] FAILED (${failures.length} file(s)):\n`);
    for (const row of failures) {
      const first = row.attempts[0];
      const timeout = row.attempts.find((attempt) => attempt.timedOut);
      if (first && first.exitHang) {
        // Print the row's own reasons (e.g. the [flaky-recurrence] message and
        // its `bash tools/deflake.sh` pointer) FIRST -- the exit-hang detail is
        // appended, never substituted for it, so a recurrence FAIL never looks
        // like a bare exit-hang classification that ignored the rerun.
        const reasonText = (row.reasons || []).join('; ');
        failureWrite(`  - ${row.file}: ${reasonText ? `${reasonText} (${exitHangDetail(first)})` : exitHangDetail(first)}\n`);
        failureWrite(stuckChildLine(first));
      } else if (timeout) {
        failureWrite(`  - ${row.file}: killed after ${timeout.fileTimeoutMs}ms (possible synchronous spin)\n`);
      } else {
        failureWrite(`  - ${row.file}: ${row.reasons.join('; ')}\n`);
      }
    }
  }
}

// Tiny PRIVATE
// synchronous proof readers for the inherited delegated owner's boundary. Both the
// CALL and every property extraction happen inside ONE guarded read, so an owner
// that throws -- or returns an object whose own getters throw -- is UNVERIFIED,
// never an escape. Raw values are projected UNCHANGED (no `undefined` -> `false`
// coercion): a missing or non-boolean flag is unknown, and unknown is never clean.
//
// A proof value may in fact BE a genuine promise (this synchronous boundary must never
// await one). Observing its rejection INTRINSICALLY keeps a rejected proof from
// surfacing as an unhandled rejection, while an arbitrary object's own `then` is never
// read here: `Promise.prototype.then.call` throws for a receiver with no promise slots,
// and that throw is the expected outcome. The derived promise cannot reject -- its only
// handler returns undefined -- and it is never awaited.
function observeRejectedBoundaryPromise(value) {
  try {
    Promise.prototype.then.call(value, undefined, () => {});
  } catch {
    /* expected: a receiver that is not a genuine promise cannot be observed; the proof stays unverified */
  }
}
exports.loadCacheGraph = loadCacheGraph;
exports.relativeFile = relativeFile;
exports.medianOf = medianOf;
exports.orderFilesLongestFirst = orderFilesLongestFirst;
exports.partitionRunFirst = partitionRunFirst;
exports.orderFilesForRun = orderFilesForRun;
exports.assertRunFirstPermutation = assertRunFirstPermutation;
exports.runFirstPermutationError = runFirstPermutationError;
exports.runFirstKeys = runFirstKeys;
exports.classificationLookupFile = classificationLookupFile;
exports.inferLane = inferLane;
exports.resourceRequestFor = resourceRequestFor;
exports.deriveFileSpec = deriveFileSpec;
exports.backgroundBrokerOwner = backgroundBrokerOwner;
exports.SLOT_WAIT_EVENT = SLOT_WAIT_EVENT;
exports.slotWaitMetricRow = slotWaitMetricRow;
exports.appendSlotWaitMetric = appendSlotWaitMetric;
exports.annotateCacheEligibility = annotateCacheEligibility;
exports.bundleResourcesFor = bundleResourcesFor;
exports.medianOfDurations = medianOfDurations;
exports.planBundles = planBundles;
exports.buildUnitBundleEntries = buildUnitBundleEntries;
exports.legacyAttemptVerdict = legacyAttemptVerdict;
exports.shadowCompareAttemptVerdict = shadowCompareAttemptVerdict;
exports.readJsonIfPresent = readJsonIfPresent;
exports.writeJsonAtomic = writeJsonAtomic;
exports.resolveTree = resolveTree;
exports.gatePreflightError = gatePreflightError;
exports.realCheckoutName = realCheckoutName;
exports.changedPathsFromPlan = changedPathsFromPlan;
exports.changedTestFilesForProject = changedTestFilesForProject;
exports.planDispositionsByRepoFile = planDispositionsByRepoFile;
exports.normalizeFailureText = normalizeFailureText;
exports.failureTextFor = failureTextFor;
exports.classifyHarnessFailure = classifyHarnessFailure;
exports.groupHasMembers = groupHasMembers;
exports.groupLimit = groupLimit;
exports.defaultPath = defaultPath;
exports.streaksStorePath = streaksStorePath;
exports.canonicalizeImmediateResultParent = canonicalizeImmediateResultParent;
exports.normalizeConcurrency = normalizeConcurrency;
exports.attemptsFor = attemptsFor;
exports.exitHangDetail = exitHangDetail;
exports.stuckChildLine = stuckChildLine;
exports.gitOne = gitOne;
exports.attributeRedFailures = attributeRedFailures;
exports.printResult = printResult;
exports.observeRejectedBoundaryPromise = observeRejectedBoundaryPromise;

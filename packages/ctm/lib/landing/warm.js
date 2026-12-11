'use strict';
// The WARM PLAN — instrumentation only.
//
// While the head job gates, the runner predicts each waiting job's merged tree (`main` ⊕ the jobs
// ahead of it in queue order ⊕ itself), computes the planner's selection on that predicted tree and,
// per selected test, reads the content-addressed result cache. What has no cached pass on the
// predicted tree is the job's Δ.
//
// THIS MODULE RUNS NO TEST PROCESS. It builds git objects (`train.buildBatchTrain`, called as is),
// moves ONE reusable detached worktree (`land-warm`, `train.trainDirFor(trainsRoot, 'warm')`)
// between the predicted trees, and reads the cache. A warm record is ADVISORY: nothing in admission,
// proof lookup, batch verdicts or the fence reads `job.warm` — this is the plan half and
// the (budgeted, background-tenant) run half.
//
// NO CYCLE: `queue.js` never requires this module. The sweep reaches it through the deps literal
// `bin/land.js` builds for `queue.sweepConflictPreviews` (`sweepDeps.warm`), so the only edge is
// `bin/land.js -> warm.js -> queue.js`.

const fs = require('fs');
const path = require('path');

const { boolFlag, intFlag, createEnvFlags } = require('../env-flags');
const git = require('./git');
const queue = require('./queue');
// The moot-preempt predicate (lib/landing/stop.js, a leaf module — no
// cycle through queue.js). A job carrying one is still about to be run, so it is still worth warming.
const { isMootPreempt } = require('./stop');
const train = require('./train');
const windowLib = require('./window');
const warmLint = require('./warm-lint');
const { DEFAULT_BATCH_MAX } = require('./config');
// The planner, digest, cache and env modules live in the repository's bin/, which the public
// create-memda payload does not ship (runtime-closure-policy.json declares them optional-absent). They
// are loaded on first use inside `plan` -- never at module load -- so an installed package loads this
// module, and a sweep there REPORTs each job as unplannable instead of crashing (the
// verifier-tip-rerun.js pattern).

const WARM_DEPTH_DEFAULT = 3;
const WARM_MAX_TESTS_DEFAULT = 200; // (the test budget; this module only reports it)
// A plan that selects more run-disposition files than this says nothing useful about
// overlap, so the job's recorded `impact` collapses to `all`. `LAND_WARM_IMPACT_MAX_FILES` overrides.
const WARM_IMPACT_MAX_FILES = 2000;
// The ONE reusable worktree's train id: `train.trainDirFor(trainsRoot, 'warm')` is `<trainsRoot>/land-warm`.
const WARM_TRAIN_ID = 'warm';

// `boolFlag`/`intFlag` read `process.env` through the shared singleton. An explicit `env` (the tests'
// seam) gets its own reader so a case never mutates `process.env` at module top.
function flagsFor(env) {
  return env === undefined || env === process.env ? { boolFlag, intFlag } : createEnvFlags({ env });
}

// `LAND_WARM`, default ON; `0` disables the whole feature (the sweep then writes nothing at all).
function enabled(env = process.env) {
  return flagsFor(env).boolFlag('LAND_WARM', true);
}

// `LAND_WARM_DEPTH`, default 3 — how many runnable queued jobs are predicted per pass. The
// caller clamps it to the current window (`window.effectiveWindow`) as well; a malformed value reads
// as the default, never as "predict everything".
function warmDepth(env = process.env) {
  const value = flagsFor(env).intFlag('LAND_WARM_DEPTH', WARM_DEPTH_DEFAULT);
  return Number.isInteger(value) && value >= 1 ? value : WARM_DEPTH_DEFAULT;
}

// The current window, computed exactly as the runner computes it for the next train
// (`window.effectiveWindow` is pure; the persisted counter is the floor, the fill's ceiling is `max`).
// The warm depth is never wider than this: a serial repository warms exactly one job.
function warmWindow(root, config, runnableCount) {
  const max = config && config.batch && Number.isInteger(config.batch.max) ? config.batch.max : DEFAULT_BATCH_MAX;
  return windowLib.effectiveWindow({
    persisted: windowLib.readWindow(root).size,
    max,
    runnableCount,
    lastVerdict: windowLib.readWindowVerdict(root),
  });
}

// The file list a plan SELECTS to run — the same "run" disposition rule `selected` counts.
function runFiles(built) {
  const dispositions = built && Array.isArray(built.dispositions) ? built.dispositions : [];
  return dispositions
    .filter((row) => row && row.disposition === 'run' && typeof row.file === 'string' && row.file)
    .map((row) => row.file);
}

// The own-set budget — how many files still describe "this job's tests" rather than "the
// whole repository". Read per call, through the shared env-flags parser, exactly like the depth flag.
function warmImpactMaxFiles(env = process.env) {
  const value = flagsFor(env).intFlag('LAND_WARM_IMPACT_MAX_FILES', WARM_IMPACT_MAX_FILES);
  return Number.isInteger(value) && value >= 1 ? value : WARM_IMPACT_MAX_FILES;
}

// What a plan says this job needs. A broad or component fallback means the planner refuses
// to name a narrow set, and a selection wider than the budget is no better for an overlap test, so
// both collapse to `all` ("assume it needs everything"). The list is deduped and sorted so two sweeps
// that measured the same thing produce the same record.
function impactOfPlan(built, deps) {
  if (built && built.fallback) return { all: true, files: null };
  const files = [...new Set(runFiles(built))].sort();
  if (files.length > warmImpactMaxFiles(deps.env)) return { all: true, files: null };
  return { all: false, files };
}

function memberOf(job) {
  return { id: job.id, tip: job.tip, branch: job.branch, title: job.title };
}

function messageOf(error) {
  return error && error.message ? error.message : String(error);
}

// The predicted tree of every waiting job.
//
// `jobs` are the runnable queued jobs IN QUEUE ORDER, already capped to the depth. Job k's tree is
// `main ⊕ jobs ahead of k ⊕ job k`, built by `train.buildBatchTrain` — called as is, never copied.
// The base commit is pinned from the first train built, so a target that moves mid-pass cannot
// re-root the later predictions under the first one (the same `baseOid` rule).
//
// A job with a `conflictPreview` (`'conflict'`) or a `hold` (`'held'`) cannot be part of a chain, so
// it is skipped AND every job behind it is `'behind_skipped'` — their prediction would have to
// include a member that cannot merge.
function predict({ cwd, target, jobs }) {
  const list = Array.isArray(jobs) ? jobs : [];
  const predictions = [];
  const members = [];
  let baseOid;
  let blocked = false;
  for (const job of list) {
    if (blocked) {
      predictions.push({ jobId: job.id, base: null, tree: null, train: null, skipped: 'behind_skipped' });
      continue;
    }
    if (job.conflictPreview) {
      blocked = true;
      predictions.push({ jobId: job.id, base: null, tree: null, train: null, skipped: 'conflict' });
      continue;
    }
    if (job.hold) {
      blocked = true;
      predictions.push({ jobId: job.id, base: null, tree: null, train: null, skipped: 'held' });
      continue;
    }
    const candidate = [...members, memberOf(job)];
    const built = train.buildBatchTrain(cwd, target, candidate, baseOid === undefined ? {} : { baseOid });
    if (baseOid === undefined) baseOid = built.base;
    // A member whose MERGE onto the chain head conflicts is dropped by the train builder itself;
    // it is exactly the `'conflict'` case, and the jobs behind it are behind a job that did not merge.
    if (built.skipped.some((row) => row.id === job.id)) {
      blocked = true;
      predictions.push({ jobId: job.id, base: built.base, tree: null, train: null, skipped: 'conflict' });
      continue;
    }
    members.push(memberOf(job));
    predictions.push({ jobId: job.id, base: built.base, tree: built.tree, train: built.train, skipped: null });
  }
  return predictions;
}

// Is `dir` a REGISTERED, non-prunable worktree of this repository? Asked of git itself (no fs stat on
// a landing path -- main-thread-lint): a leftover directory git no longer knows is not reusable, and
// `train.addTrainWorktree`'s own prepare step removes it before re-adding. Git prints the real path,
// so the match is on the trailing `<trains-dir>/land-warm` segments as well as the resolved path.
function isRegisteredWorktree(cwd, dir, listWorktrees = train.worktreeList) {
  const want = path.resolve(dir);
  const tail = path.join(path.basename(path.dirname(want)), path.basename(want));
  return listWorktrees(cwd).some((entry) => !entry.prunable && !entry.bare
    && (path.resolve(entry.path) === want || path.resolve(entry.path).endsWith(path.sep + tail)));
}

function warmJob(prediction) {
  return { id: WARM_TRAIN_ID, branch: WARM_TRAIN_ID, title: 'warm prediction', tip: prediction.train };
}

// ONE reusable detached worktree, `land-warm`, moved to the predicted train.
//
// Created once (`git worktree add --detach`, through train.js's own helper so the prune/lock rules
// are the module's and not a second copy), afterwards moved with `git checkout --detach <train>`.
// `train.linkCachePaths` symlinks `landing.cachePaths` in — and when `landing.refresh` entries exist
// they run through `train.refreshTrain`'s own pass (whose `prepareWorktree` hook is exactly the
// moment cache paths must be linked), so a tree-derived pin is as fresh in the warm worktree as it
// is on a real train.
//
// The refresh pass may re-commit the train (`refreshTrain`'s plumbing write does not move HEAD), so
// the worktree is detached onto the refreshed commit and `prediction.train`/`prediction.tree` are
// updated in place — the caller's next step (`plan`) then reads the tree the planner will see.
async function checkout(args, deps = {}) {
  const { cwd, trainsRoot, prediction, sourceDir = cwd } = args;
  const cachePaths = Array.isArray(args.cachePaths) ? args.cachePaths : [];
  const refreshEntries = Array.isArray(args.refreshEntries) ? args.refreshEntries : [];
  const runGitRaw = deps.runGitRaw || git.runGitRaw;
  const dir = train.trainDirFor(trainsRoot, WARM_TRAIN_ID);

  if (refreshEntries.length) {
    // The refresh pass itself is injectable (`deps.refreshTrain`) so a unit case can drive the
    // "checkout rewrote the train" path — the chain's own base is exactly that rewritten commit — with
    // no real worktree and no real regenerating script.
    const refreshTrain = deps.refreshTrain || train.refreshTrain;
    const refreshed = await refreshTrain({
      cwd,
      dir,
      job: warmJob(prediction),
      built: { base: prediction.base, tree: prediction.tree, train: prediction.train },
      entries: refreshEntries,
      log: deps.log || null,
      signal: deps.signal || null,
      prepareWorktree: () => train.linkCachePaths(dir, sourceDir, cachePaths),
    });
    if (refreshed && refreshed.train && refreshed.train !== prediction.train) {
      detach(runGitRaw, dir, refreshed.train);
      prediction.train = refreshed.train;
      prediction.tree = refreshed.tree;
    }
    return dir;
  }

  if (isRegisteredWorktree(cwd, dir, deps.worktreeList)) detach(runGitRaw, dir, prediction.train);
  else train.addTrainWorktree(cwd, dir, prediction.train, WARM_TRAIN_ID);
  train.linkCachePaths(dir, sourceDir, cachePaths);
  return dir;
}

function detach(runGitRaw, dir, ref) {
  const argv = ['checkout', '--detach', ref];
  const res = runGitRaw(dir, argv);
  if (res.status !== 0) throw git.gitFailed(dir, argv, res);
}

// The plan is COMPUTED, never run.
//
// `dir` is the `land-warm` checkout (detached at the predicted tree) and `planBase` is the job's plan
// base. The planner runs in snapshot mode — which requires the root's HEAD to equal the target
// (tools/test-plan.js:588-591), true by construction here — and per selected test the digest and the
// cache decision are read. `delta` is the selected, cache-ELIGIBLE tests with no cached pass;
// `ineligible` counts the rest.
//
// Internals are injectable (`deps.plan`, `deps.decide`, `deps.digestForTest`, `deps.eligibilityDecision`,
// `deps.lookupDecision`, `deps.loadGraph`, `deps.blobShaMap`) so the acceptance cases can drive it
// with a fake planner and a fixture cache. No test process is spawned by either path.
//
// `ownBase` is the job's OWN base — `main` for the first job of a chain, the REFRESHED train
// of the job ahead of it for every later one (`sweepOnce` passes it). It is the refreshed commit and
// not the one `predict` built, because job k's train is built on the UNrefreshed predecessor while job
// k's own diff must not include the jobs ahead's derived-file regeneration (a derived path can force a
// planner fallback, i.e. an `all` impact). `planBase` stays what the plan always measured (the main-based
// Δ); the SECOND planner call, over `ownBase`, exists only to name the job's own affected set, because
// the main-based selection includes every job ahead of this one. `jobTip` is the tip the record's
// impact is bound to, so a re-tip makes the record stale (the reader sees this).
function plan(args, deps = {}) {
  const { dir, root, prediction, planBase, ownBase, jobTip = null } = args;
  const started = Date.now();
  const planFn = deps.plan || require('../../../../tools/test-plan').buildPlan;
  // `target: prediction.train` is what makes the planner's own snapshot check
  // (`HEAD === target`) run: a worktree that is not where the prediction says fails loudly here.
  const built = planFn({ root: dir, base: planBase, target: prediction.train, mode: 'snapshot' });
  const selected = runFiles(built);
  const decide = typeof deps.decide === 'function' ? deps.decide : makeDecider(dir, deps, selected);
  let ineligible = 0;
  const delta = [];
  for (const file of selected) {
    const decision = decide(file);
    if (!decision || !decision.eligible) {
      ineligible += 1;
      continue;
    }
    if (!decision.hit) delta.push(file);
  }
  // No `ownBase`, or an own base EQUAL to the plan base (the first job of a chain): the first call
  // already measured exactly this job's own diff, so there is no second call and no second cost.
  let impact;
  let impactError = null;
  if (ownBase === undefined || ownBase === planBase) {
    impact = impactOfPlan(built, deps);
  } else {
    try {
      impact = impactOfPlan(planFn({ root: dir, base: ownBase, target: prediction.train, mode: 'snapshot' }), deps);
    } catch (error) {
      /* REPORT: the own-set call failed, so this job's impact is UNKNOWN. The record is
         still written — the main-based Δ is real — and a null impact reads as "never pass over",
         so a broken planner call can only cost the overlap optimisation, never starve the job. */
      impact = null;
      impactError = messageOf(error);
    }
  }
  const record = {
    jobId: prediction.jobId,
    base: prediction.base,
    tree: prediction.tree,
    // The train this record measured, AFTER `checkout`'s refresh pass may have rewritten it.
    train: prediction.train,
    jobTip,
    selected: selected.length,
    delta,
    ineligible,
    impact,
    // `planMs` covers BOTH planner calls (the second one only when it happened).
    planMs: Date.now() - started,
    at: new Date().toISOString(),
  };
  if (impactError !== null) record.impactError = impactError;
  return record;
}

// The per-file digest must be the RUNNER's own descriptor, or Δ over-reports
// (`fileTimeoutMs`, `resourceClass` and `component` are all digest manifest keys —
// tools/test-input-digest.js:428-438) and the acceptance criterion ("a second plan on the same tree reports Δ = 0")
// cannot hold. `cacheDescriptorFor` (tools/lib-test-cache-descriptor.js:104-186) is the single
// implementation the adapter's own `annotateCacheEligibility` calls
// (tools/test-runner-adapter.js:156-172), so the plan half routes through it with the same inputs:
// the launcher's project, project root, resource vector and file-timeout env. Every `require` of the
// repository's `bin/` stays LAZY — the public payload does not ship `bin/`.
// The graph the descriptor is asked to trust carries its SOURCE AUTHORITY beside it
// (`graph.cacheSource = loaded.sourceAuthority`), and a test file's own parent directory has to join
// the scan roots or the file's closure is uncovered and every cache decision comes back
// `unknown-blob`. Both are exactly what the adapter's own `loadCacheGraph` does, so it is CALLED here,
// never copied: the repo-relative `file` is resolved against the tree as both repo and project root.
//
// ONE graph per (tree, launcher), over ALL of that launcher's selected files — the way the runner builds
// one per run. Calling this function once PER FILE (hundreds of graph builds per job) caused a
// wedge/OOM; `loadCacheGraph` already expands the scan roots for every file it is handed, so a shared
// graph covers each file's closure exactly as its own graph did.
function cacheGraphFor(dir, files, deps) {
  const adapterLib = deps.adapterLib || require('../../../../tools/test-runner-adapter');
  const list = Array.isArray(files) ? files : [files];
  return adapterLib.loadCacheGraph(dir, dir, list.map((file) => ({ file })));
}

function defaultResourcesFor(dir, deps) {
  const adapterLib = deps.adapterLib || require('../../../../tools/test-runner-adapter');
  const groupsLib = deps.groupsLib || require('../../../../tools/lib-test-groups');
  const cache = new Map();
  return (project, projectRoot, file) => {
    if (Array.isArray(deps.resourceClass)) return deps.resourceClass;
    if (!cache.has(projectRoot)) {
      let groupsConfig;
      try {
        groupsConfig = groupsLib.loadTestGroups(path.join(projectRoot, 'tests', 'test-groups.json'), projectRoot, { files: [file], repoRoot: dir });
      } catch (error) { /* expected: a project with no group file — `deriveFileSpec`'s own default */ groupsConfig = { groups: {}, membership: {} }; }
      cache.set(projectRoot, groupsConfig);
    }
    try {
      return adapterLib.deriveFileSpec({ project, projectRoot, file, groupsConfig: cache.get(projectRoot) }).resources || [];
    } catch (error) {
      /* expected: a file `deriveFileSpec` refuses — no resource class is the honest answer */
      return [];
    }
  };
}

// The tooling identity the descriptor demands (`cacheSourceKnown`, tools/lib-test-cache-descriptor.js:40-47)
// has to be the identity of the tree the plan MEASURES — the `land-warm` checkout — not of the process
// that happens to be planning. `tools/lib-test-cache-descriptor.js` computes it from its own `__dirname`, so
// a plan run from the main checkout would find `root !== <warm dir>` and call EVERY file ineligible (Δ
// would be 0 for ever). The three CORE_INPUTS blobs are hashed here exactly as that module does.
// ASYNC on purpose: this runs on the runner's main thread, where a synchronous read of three large
// files per approach would block the lease heartbeat (main-thread-lint). One memoized promise per
// checkout, because a sweep measures the same worktree for every job it plans.
const toolchainIdentities = new Map();

function toolchainIdentityFor(dir, deps = {}) {
  const fsImpl = deps.fs || fs.promises;
  const cryptoLib = deps.crypto || require('crypto');
  const cached = toolchainIdentities.get(dir);
  if (cached) return cached;
  const pending = (async () => {
    try {
      const descriptorLib = deps.descriptorLib || require('../../../../tools/lib-test-cache-descriptor');
      const root = await fsImpl.realpath(dir);
      const shas = {};
      for (const [key, rel] of Object.entries(descriptorLib.CORE_INPUTS)) {
        const bytes = await fsImpl.readFile(path.join(root, rel));
        shas[key] = cryptoLib.createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
      }
      return { root, shas };
    } catch (error) {
      /* expected: a tree that does not ship bin/ (the public payload, a fixture) has no tooling identity
         — the descriptor's own default then refuses the cache, which is the honest answer */
      return null;
    }
  })();
  toolchainIdentities.set(dir, pending);
  return pending;
}

function deciderFor(dir, deps, cacheLib, envLib, launcherOf, loadGraph, blobShaMap, selected = null) {
  const resourcesFor = deps.resourcesFor || defaultResourcesFor(dir, deps);
  const lookupDecision = deps.lookupDecision || cacheLib.lookupDecision;
  const cacheDir = deps.cacheDir;
  const toolchainIdentity = deps.toolchainIdentity;
  const graphs = new Map();
  // The plan's selected files, grouped by launcher id, computed once on first use: the graph a
  // launcher's files share is built over exactly this list.
  let filesByLauncher = null;
  const launcherFiles = (launcherId, rel) => {
    if (!Array.isArray(selected)) return [rel];
    if (!filesByLauncher) {
      filesByLauncher = new Map();
      for (const entry of selected) {
        const each = String(entry);
        const route = launcherOf(each);
        if (!route || !route.launcher) continue;
        if (!filesByLauncher.has(route.launcher.id)) filesByLauncher.set(route.launcher.id, []);
        filesByLauncher.get(route.launcher.id).push(each);
      }
    }
    const list = filesByLauncher.get(launcherId);
    return list && list.includes(rel) ? list : [rel];
  };
  let blobShaOf;
  return (file) => {
    const rel = String(file);
    const routed = launcherOf(rel);
    if (!routed || !routed.launcher) return { eligible: false, reason: 'no-launcher' };
    const project = PROJECT_OF_LAUNCHER[routed.launcher.id] || 'root';
    const projectRoot = routed.launcher.dir ? path.join(dir, routed.launcher.dir) : dir;
    // One graph per LAUNCHER, over all of its selected files (see `cacheGraphFor`). The graph is keyed
    // REPO-relative (the convention `blobShaOf` and the closure use); the descriptor below still gets
    // the launcher's own project-relative form, exactly as the adapter does. A file outside the
    // selected list (a direct caller) gets a graph of its own, as before.
    const files = launcherFiles(routed.launcher.id, rel);
    const graphKey = files.length === 1 ? `file:${rel}` : `launcher:${routed.launcher.id}`;
    let graph = deps.graph || graphs.get(graphKey);
    if (!graph) { graph = loadGraph(dir, files); graphs.set(graphKey, graph); }
    if (deps.blobShaOf) blobShaOf = deps.blobShaOf;
    if (!blobShaOf) blobShaOf = blobShaMap(dir);
    let descriptor;
    try {
      descriptor = (deps.descriptorLib || require('../../../../tools/lib-test-cache-descriptor')).cacheDescriptorFor(
        routed.file,
        resourcesFor(project, projectRoot, routed.file),
        {
          projectRoot,
          repoRoot: dir,
          project,
          graph,
          blobShaOf,
          quarantinedFiles: deps.quarantinedFiles || new Set(),
          flakyFile: deps.flakyFile,
          tierForFile: envLib.tierForFile,
          fileTimeoutFn: (relFile) => envLib.fileTimeoutMsFor(relFile, { env: deps.env || process.env, envKey: FILE_TIMEOUT_ENV[project] }),
          ...(toolchainIdentity ? { toolchainIdentity } : {}),
        },
      );
    } catch (error) {
      /* REPORT: a descriptor that throws is ineligible, never a crashed plan */
      return { eligible: false, reason: `descriptor:${messageOf(error)}` };
    }
    if (!descriptor || !descriptor.eligible) return { eligible: false, reason: descriptor ? descriptor.reason : 'ineligible' };
    const decision = lookupDecision(descriptor.digest, cacheDir === undefined ? {} : { dir: cacheDir });
    const value = decision && decision.value ? decision.value : null;
    return { eligible: true, digest: descriptor.digest, hit: Boolean(value && value.verdict === 'PASS'), reason: decision ? decision.reason : null };
  };
}

// The real per-test composition: the runner's OWN cache descriptor (digest + eligibility) and the
// cache decision (`tools/test-result-cache.js`). A cache row is a HIT only when it is a verified PASS
// for that digest — a FAIL row or a missing entry is exactly what Δ is for. The graph and blob map
// are loaded lazily, once per plan.
function makeDecider(dir, deps, selected = null) {
  const graphLib = deps.graphLib || require('../../../../tools/test-impact-graph');
  const digestLib = deps.digestLib || require('../../../../tools/test-input-digest');
  const cacheLib = deps.cacheLib || require('../../../../tools/test-result-cache');
  const envLib = deps.envLib || require('../../../../tools/lib-test-env');
  const launcherOf = deps.launcherFor || train.launcherFor;
  const loadGraph = deps.loadGraph || ((root, files) => cacheGraphFor(root, files, deps));
  const blobShaMap = deps.blobShaMap || digestLib.blobShaMap;
  return deciderFor(dir, deps, cacheLib, envLib, launcherOf, loadGraph, blobShaMap, selected);
}

// The record's impact, reduced to the one token a signature can compare — `all`, `-` for
// an unknown (null) impact, or the sorted file list itself. Two impacts that differ in nothing a
// reader acts on must reduce to the same token.
function impactToken(impact) {
  if (!impact || typeof impact !== 'object') return '-';
  if (impact.all) return 'all';
  const files = Array.isArray(impact.files) ? impact.files : [];
  return files.join(',');
}

// The record a job carries. Its SIGNATURE is everything a reader acts on — the base, the tree, the
// counts, the Δ itself, and the tip the impact is bound to and the impact — never `at`:
// two sweeps that measured the same thing write nothing, so a queue that is not moving does not churn
// its job files (the same rule the conflict preview's `previewSignature` follows).
//
// Note on `train`: the record carries the predicted train's commit OID (the reader checks the
// worktree out at it), but the SIGNATURE does not compare it. A train commit is rebuilt with
// `git commit-tree` on every pass (`train.buildBatchTrain`), whose OID embeds the committer timestamp,
// while `warm.tree` — the train's TREE, and the deterministic half of the measurement —
// already covers its content. Comparing the OID would make two passes over an
// UNCHANGED queue churn every chained job's file once a second, which is exactly what the signature
// exists to prevent. The jobs behind the head are the ones affected: job 1 is a fast-forward, so its
// train IS its own commit and never moves.
function warmSignature(warm) {
  if (!warm || typeof warm !== 'object') return '-';
  if (warm.skipped) return `skipped:${warm.skipped}`;
  const delta = Array.isArray(warm.delta) ? warm.delta : [];
  return [
    warm.base, warm.tree, warm.selected, warm.ineligible, delta.join(','),
    warm.jobTip, impactToken(warm.impact), lintToken(warm.lint),
  ].join('|');
}

// The precomputed admission lint, reduced to the fields a reader acts on — `cached` flips
// when the precompute finishes and `verdict` when the tree changes, and both are worth one rewrite.
function lintToken(lint) {
  if (!lint || typeof lint !== 'object') return '-';
  return `${lint.tree}|${lint.verdict}|${lint.cached}`;
}

function writeWarm(ctx, job, record) {
  if (warmSignature(job.warm) === warmSignature(record)) return false;
  queue.updateJob(ctx.root, job.id, { warm: record });
  return true;
}

// Called from the queue sweep (`queue.sweepConflictPreviews` -> `sweepDeps.warm`).
//
// `!enabled()` writes NOTHING and returns 0. Otherwise the first `depth` runnable queued jobs are
// predicted, and each non-skipped prediction is checked out (one reused `land-warm` worktree) and
// planned. A failure on ONE job is REPORTed through `deps.progress` and the job keeps whatever warm
// record it already had — the sweep is advisory and never breaks the queue (the same disposition
// `sweepConflictPreviews` gives a single uncomputable merge-tree).
//
// Async: the refresh pass (`train.refreshTrain`) is. The caller in `queue-holds.js` does not await it
// — warm planning must never delay the sweep.
// A repo with no
// `tests/test-contracts.json` has NOTHING to warm, but `tools/test-plan.js#loadContracts` raises the
// same ENOENT for every job of the pass — so a workspace repo printed
// `warm: job <id> skipped (ENOENT: … trains/land-warm/tests/test-contracts.json)` once per job, every
// pass, forever. This module-level flag is what makes the replacement "at most ONE line per process":
// the pass runs in its own process (`bin/land-warm-sweep.js`), and `sweep`'s coalescing loop can drive
// a second pass through the same process — the notice must not repeat there either.
let noContractsNoticed = false;
// `tools/test-plan.js#loadContracts` reads the public file with a bare `fs.readFileSync`, so the ENOENT
// is Node's own and its message names the file (the separator is platform-shaped).
const MISSING_CONTRACTS_RE = /tests[\\/]test-contracts\.json/;

/**
 * Is this the planner's "there are no test contracts in this repo" refusal? An ENOENT whose message
 * names `tests/test-contracts.json`. Any OTHER read error — EACCES, a malformed contracts file, a git
 * failure during checkout — is not this and keeps today's per-job line.
 */
function isMissingTestContracts(error) {
  return Boolean(error) && error.code === 'ENOENT' && MISSING_CONTRACTS_RE.test(String(error.message || ''));
}

/** The test seam: forget the once-per-process notice so a case can assert the FIRST line it causes.
 *  Nothing in production resets it — a process's repo does not change under it. */
function _resetNoContractsNotice() {
  noContractsNoticed = false;
}

async function sweepOnce(ctx, workdir, config, deps = {}) {
  const progress = typeof deps.progress === 'function' ? deps.progress : () => {};
  if (!enabled(deps.env)) return 0;
  const target = config && config.target ? config.target : 'main';
  const revParseOrNull = deps.revParseOrNull || git.revParseOrNull;
  const targetTip = revParseOrNull(workdir, train.targetRef(target));
  if (!targetTip) return 0;
  const runnable = queue.peekRunnable(ctx.root, { targetTip });
  if (!runnable.length) return 0;
  // The window the NEXT draw uses, computed once — the warm depth is never wider than it.
  const window = warmWindow(ctx.root, config, runnable.length);
  const depth = Math.min(warmDepth(deps.env), window);
  const jobs = runnable.slice(0, depth).map((id) => queue.readJob(ctx.root, id)).filter(Boolean);
  if (!jobs.length) return 0;

  let predictions;
  try {
    predictions = predict({ cwd: workdir, target, jobs });
  } catch (error) {
    /* REPORT: a pass that cannot predict a tree writes nothing at all — every job keeps the warm
       record it already had, and the next pass re-measures */
    progress(`warm: prediction skipped (${messageOf(error)})`);
    return 0;
  }

  const trainsRootOf = deps.trainsRootFor || ((cwd) => train.trainsRoot(cwd, git.commonDir(cwd)).dir);
  const trainsRoot = trainsRootOf(workdir);
  // The tree the NEXT draw will be admitted against is linted HERE, one draw deep,
  // through the admission's own producer (warm-lint.js), on background broker capacity only. Awaiting it
  // costs the pass its duration but never the runner: `sweep` is un-awaited by the queue, and the lint's
  // single flight is inside the pass. Advisory — a lint that cannot run records no field at all.
  const lint = await warmLint.warmLintOnce(ctx, workdir, config, { predictions, window, trainsRoot, signal: deps.signal, deps });
  let written = 0;
  // The next job's OWN base — the train of the job ahead AS `checkout` LEFT IT (the refreshed
  // commit; `prediction.train` is rewritten in place by the refresh pass). The first planned job is
  // based on `prediction.base` (the main tip the chain was built on). Job k's train is BUILT on job
  // k-1's UNrefreshed train, so measuring job k from that unrefreshed commit would fold the jobs
  // ahead's derived-file regeneration into job k's own diff — and a derived path can force a planner
  // fallback, i.e. an `all` impact. A skipped prediction stops the chain (the jobs behind it are
  // `behind_skipped`), so only non-skipped predictions ever reach here.
  let predecessorTrain = null;
  for (let index = 0; index < predictions.length; index += 1) {
    const prediction = predictions[index];
    const job = jobs[index];
    let builtTrain = null;
    try {
      if (prediction.skipped) {
        if (writeWarm(ctx, job, { base: prediction.base || null, skipped: prediction.skipped, at: queue.nowIso() })) written += 1;
        continue;
      }
      builtTrain = prediction.train;
      const ownBase = predecessorTrain === null ? prediction.base : predecessorTrain;
      const dir = await checkout({
        cwd: workdir,
        trainsRoot,
        prediction,
        sourceDir: workdir,
        cachePaths: config && config.cachePaths,
        refreshEntries: config && config.refresh,
      }, deps);
      // From here on the chain advances on the REFRESHED train.
      predecessorTrain = prediction.train;
      // The plan base is the job's own recorded base when it has one (the commit its preview was
      // measured against), else the predicted train's own base. `ownBase` is the SEPARATE,
      // job-own base the impact is measured against.
      // The cache descriptor is only trusted for the tooling of the tree it MEASURES, so the
      // identity of THIS checkout is resolved (async, memoized) and handed to the planner's decider.
      const identity = deps.toolchainIdentity === undefined ? await toolchainIdentityFor(dir, deps) : deps.toolchainIdentity;
      const record = plan(
        { dir, root: ctx.root, prediction, planBase: job.base || prediction.base, ownBase, jobTip: job.tip },
        identity ? { ...deps, toolchainIdentity: identity } : deps,
      );
      // The precompute rides the record of the job whose train tree it measured, so
      // `land status`/stats can show it. It is a REPORT: nothing in admission reads it.
      if (!lint.skipped && lint.jobId === prediction.jobId) {
        record.lint = { tree: lint.tree, verdict: lint.verdict, cached: lint.cached };
      }
      if (writeWarm(ctx, job, record)) written += 1;
    } catch (error) {
      /* REPORT: advisory — one job whose prediction cannot be planned is skipped (its previous warm
         record stands) and the next job is still measured. The chain still advances, on the
         train this job was BUILT with — the commit the job behind it was itself built on. */
      if (isMissingTestContracts(error)) {
        /* No test contracts in this repo — nothing to warm. Every REMAINING job would fail on the
           same missing file, so say it once (see `noContractsNoticed`) and end the pass instead of
           printing one ENOENT per job. Nothing was planned for this job either, so stopping here loses
           no record; `maybeStartRun` below still runs, unchanged. */
        if (!noContractsNoticed) {
          noContractsNoticed = true;
          progress('warm: no test contracts in this repo — nothing to warm');
        }
        break;
      }
      if (builtTrain !== null) predecessorTrain = builtTrain;
      progress(`warm: job ${prediction.jobId} skipped (${messageOf(error)})`);
    }
  }
  // The records are written, so the run half starts HERE — there is no call site in
  // `bin/land.js`. Un-awaited on purpose: a run must never delay the sweep.
  maybeStartRun(ctx, workdir, config, runnable, jobs, deps);
  return written;
}

// Single flight (ONE reusable `land-warm` checkout). The queue sweep calls this un-awaited after
// every landing, so a second call can arrive while a pass is still checking out or planning; two
// passes would then move the same worktree under each other. A call that arrives mid-pass records
// "run again" with its own (newest) arguments and returns 0; when the pass ends, exactly one more pass
// runs for the latest call, so the newest queue state is always measured and passes never overlap.
let inFlight = null;
let pendingArgs = null;

function sweep(ctx, workdir, config, deps = {}) {
  if (inFlight) {
    pendingArgs = [ctx, workdir, config, deps];
    return Promise.resolve(0);
  }
  const run = async (args) => {
    let written = 0;
    let next = args;
    while (next) {
      pendingArgs = null;
      written += await sweepOnce(...next);
      next = pendingArgs;
    }
    return written;
  };
  inFlight = run([ctx, workdir, config, deps]).finally(() => { inFlight = null; pendingArgs = null; });
  return inFlight;
}

// The `land status` row suffix. A job with no warm record prints byte-identically to
// what it printed before this change, exactly like `conflictSuffix`.
function warmSuffix(warm) {
  if (!warm || typeof warm !== 'object') return '';
  if (warm.skipped) return `  warm: skipped (${warm.skipped})`;
  const selected = Number.isFinite(warm.selected) ? warm.selected : null;
  const needs = Array.isArray(warm.delta) ? warm.delta.length : null;
  if (selected === null || needs === null) return '';
  return `  warm: selected ${selected}, needs ${needs}`;
}

// ================================================================================================
// The warm RUN
// ================================================================================================
//
// The plan half (above) says WHICH tests a waiting job's predicted tree has never been shown to
// pass. This half RUNS them, in the background, in its OWN worktree (`land-warm-run`, never the
// sweep's `land-warm`, which the sweep moves after every landing), so that when the job reaches the
// head its gate finds those tests as cache hits. The cache records by itself: all three runners
// write PASS/FAIL rows to the content-addressed result cache by default (`--no-cache` is the only
// opt-out and this module never passes it).
//
// Nothing here touches admission, proof lookup, batch verdicts or the fence: the result is one
// advisory record (`job.warmRun`) and, when a predicted-red set is attributed, one attention notice.
// `LAND_WARM=0` stops the plan; `LAND_WARM_RUN=0` stops the run alone.

const WARM_RUN_TRAIN_ID = 'warm-run';
const WARM_RUN_POLL_MS = 1000;
const WARM_REASON = 'warm_failing';
const WARM_CONTINUES_WHEN = 'from its current position, and this notice is not owner approval';

// The runner `project` name each launcher runs as (tools/test-runner-adapter.js PROJECTS) and the
// result-path / file-timeout env name each of that project's runners reads.
const PROJECT_OF_LAUNCHER = Object.freeze({ ctm: 'ctm', 'memda': 'memda', root: 'root' });
const RESULT_PATH_ENV = Object.freeze({ ctm: 'CTM_TEST_RESULT_PATH', 'memda': 'MEMDA_TEST_RESULT_PATH', root: null });
const FILE_TIMEOUT_ENV = Object.freeze({ ctm: 'CTM_TEST_FILE_TIMEOUT_MS', 'memda': 'MEMDA_TEST_FILE_TIMEOUT_MS', root: 'ROOT_TEST_FILE_TIMEOUT_MS' });

// The run is a SEPARATE kill switch, default ON, so planning can stay on while runs are off.
function runEnabled(env = process.env) {
  return flagsFor(env).boolFlag('LAND_WARM_RUN', true);
}

// The Δ budget, read exactly as queue-batches.js reads it (`LAND_WARM_MAX_TESTS`, through
// env-flags `intFlag`); a malformed value reads as the default, never as "run everything".
function warmRunBudget(env = process.env) {
  const value = flagsFor(env).intFlag('LAND_WARM_MAX_TESTS', WARM_MAX_TESTS_DEFAULT);
  return Number.isInteger(value) && value > 0 ? value : WARM_MAX_TESTS_DEFAULT;
}

function runPollMs(env = process.env) {
  const value = flagsFor(env).intFlag('LAND_WARM_RUN_POLL_MS', WARM_RUN_POLL_MS);
  return Number.isInteger(value) && value >= 50 ? value : WARM_RUN_POLL_MS;
}

function progressLine(deps, line) {
  if (typeof deps.progress === 'function') deps.progress(line);
}

// One runner command per launcher group. A file with no launcher is `skipped` — the same
// routing the base rerun uses (`train.launcherFor`, never a second copy of the prefix table).
function groupDelta(files, launcherOf) {
  const groups = new Map();
  const skipped = [];
  for (const file of files) {
    const routed = launcherOf(file);
    if (!routed || !routed.launcher) { skipped.push(file); continue; }
    let group = groups.get(routed.launcher.id);
    if (!group) { group = { launcher: routed.launcher, files: [] }; groups.set(routed.launcher.id, group); }
    group.files.push(routed.file);
  }
  return { groups: [...groups.values()], skipped };
}

// `baseReplayCommand`'s form (train.js:1063): `/bin/sh -c "node <argv…>"`, so a path with a space or
// a quote survives the shell.
function commandFor(group) {
  return ['node', ...group.launcher.argv(group.files)].map(train.shQuote).join(' ');
}

// Every artefact of a run lives OUTSIDE the run worktree (under `<root>/logs/`), because the
// integration contract is that `git status --porcelain` in `land-warm-run` is empty when the run is
// over. The ctm and memda runners honour `${PREFIX}_TEST_RESULT_PATH`; the root launcher
// (`tools/with-test-slots.js`) writes its receipt under a `mkdtemp()` of `os.tmpdir()`, so it is
// directed with `TMPDIR` and located by scan.
async function resultTarget(root, jobId, group, deps) {
  const base = path.join(root, 'logs', `warm-run-${jobId}`);
  const project = PROJECT_OF_LAUNCHER[group.launcher.id] || 'root';
  const envName = RESULT_PATH_ENV[project];
  if (envName) return { env: { [envName]: path.join(base, `${group.launcher.id}.result.json`) }, read: path.join(base, `${group.launcher.id}.result.json`), scanRoot: null };
  const scanRoot = path.join(base, `tmp-${group.launcher.id}`);
  const mkdir = deps.mkdir || fs.promises.mkdir;
  await mkdir(scanRoot, { recursive: true });
  return { env: { TMPDIR: scanRoot }, read: null, scanRoot };
}

async function findReceipt(scanRoot) {
  if (!scanRoot) return null;
  const stack = [scanRoot];
  const found = [];
  while (stack.length) {
    const dir = stack.pop();
    let entries;
    try { entries = await fs.promises.readdir(dir, { withFileTypes: true }); } catch (error) { /* expected: the runner never created its tmpdir — no receipt */ continue; }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) stack.push(full); else if (entry.name === 'result.json') found.push(full);
    }
  }
  return found.length === 1 ? found[0] : null;
}

// The runner's STRUCTURED output — the receipt `runProjectTestFiles` writes
// (`tests[].file` / `tests[].verdict`, tools/test-result-schema.js:211-232) — never a text scrape.
// A receipt that cannot be read, or that does not cover every file the group ran, is `null`
// (unattributable): a false notice is worse than none.
async function readRunResults({ receiptPath, scanRoot }) {
  const file = receiptPath || await findReceipt(scanRoot);
  if (!file) return null;
  let receipt;
  try { receipt = JSON.parse(await fs.promises.readFile(file, 'utf8')); } catch (error) { /* expected: not a receipt (a missing or half-written file) — unattributable */ return null; }
  if (!receipt || !Array.isArray(receipt.tests)) return null;
  const map = new Map();
  for (const row of receipt.tests) {
    if (row && typeof row.file === 'string' && row.file) map.set(row.file, String(row.verdict));
  }
  return map;
}

async function warmLog(root, jobId, deps) {
  if (deps.logFd !== undefined) return { fd: deps.logFd, owned: false };
  try {
    await fs.promises.mkdir(path.join(root, 'logs'), { recursive: true });
    const handle = await fs.promises.open(path.join(root, 'logs', `warm-run-${jobId}.log`), 'a');
    return { fd: handle.fd, owned: true, handle };
  } catch (error) {
    /* expected: an unwritable logs dir — the run still happens, output is dropped */
    return { fd: null, owned: false };
  }
}

async function closeWarmLog(log) {
  if (!log || !log.owned || !log.handle) return;
  try { await log.handle.close(); } catch (error) { /* expected: already closed by the runner path */ }
}

// The `land-warm-run` worktree, detached at `warm.train`, with the cache paths linked in (the
// runners need node_modules). A SECOND worktree, never the sweep's `land-warm`.
function prepareRunDir({ cwd, trainsRoot, dir, sourceDir, warm, cachePaths }, deps = {}) {
  const runGitRaw = deps.runGitRaw || git.runGitRaw;
  if (isRegisteredWorktree(cwd, dir, deps.worktreeList)) detach(runGitRaw, dir, warm.train);
  else train.addTrainWorktree(cwd, dir, warm.train, WARM_RUN_TRAIN_ID);
  train.linkCachePaths(dir, sourceDir, Array.isArray(cachePaths) ? cachePaths : []);
  return dir;
}

function runSeconds(started) {
  return Number(((Date.now() - started) / 1000).toFixed(3));
}

// `runDelta({ cwd, root, job, config, signal }, deps)` -> `{ ran, passed, failing, skipped,
// seconds, error }`. It NEVER throws: every failure is reported in `error`, and a group whose result
// cannot be attributed contributes NO failing file (a false notice is worse than none).
async function runDelta(args, deps = {}) {
  const started = Date.now();
  const result = { ran: false, passed: 0, failing: [], skipped: 0, seconds: 0, error: null };
  try {
    const job = args.job;
    const warm = job && job.warm ? job.warm : null;
    const delta = warm && Array.isArray(warm.delta) ? warm.delta.filter((file) => typeof file === 'string' && file) : [];
    if (!warm || !warm.train || !delta.length) { result.error = 'nothing_to_run'; }
    else {
      const revParseOrNull = deps.revParseOrNull || git.revParseOrNull;
      if (!revParseOrNull(args.cwd, `${warm.train}^{commit}`)) result.error = 'train_gone';
      else await runGroups(args, deps, warm, delta, result);
    }
  } catch (error) {
    /* REPORT: runDelta never throws — an unexpected failure is the run's own `error` field */
    result.error = messageOf(error);
  }
  result.seconds = runSeconds(started);
  result.failing = [...new Set(result.failing)].sort();
  return result;
}

async function runGroups(args, deps, warm, delta, result) {
  const trainsRootOf = deps.trainsRootFor || ((cwd) => train.trainsRoot(cwd, git.commonDir(cwd)).dir);
  const trainsRoot = trainsRootOf(args.cwd);
  const dir = await (deps.prepareDir || prepareRunDir)({
    cwd: args.cwd,
    trainsRoot,
    dir: train.trainDirFor(trainsRoot, WARM_RUN_TRAIN_ID),
    sourceDir: args.cwd,
    warm,
    cachePaths: args.config && args.config.cachePaths,
  }, deps);
  const { groups, skipped } = groupDelta(delta, deps.launcherFor || train.launcherFor);
  result.skipped = skipped.length;
  if (!groups.length) { result.error = result.error || 'no_launcher'; return; }
  const runShell = deps.runShell || train.runShell;
  const readResults = deps.readResults || readRunResults;
  const log = await warmLog(args.root, args.job.id, deps);
  try {
    for (const group of groups) {
      const target = await resultTarget(args.root, args.job.id, group, deps);
      const run = await runShell(commandFor(group), {
        cwd: group.launcher.dir ? path.join(dir, group.launcher.dir) : dir,
        extra: { CTM_TEST_SLOT_BACKGROUND: '1', ...target.env },
        signal: args.signal,
        logFd: log.fd,
      });
      result.ran = true;
      const verdicts = await readResults({ receiptPath: target.read, scanRoot: target.scanRoot, group, dir, run });
      if (!verdicts) { result.error = result.error || `unattributable:${group.launcher.id}`; continue; }
      const missing = group.files.find((file) => verdicts.get(file) === undefined);
      if (missing) { result.error = result.error || `unattributable:${group.launcher.id}`; continue; }
      for (const file of group.files) {
        const full = group.launcher.dir ? `${group.launcher.dir}/${file}` : file;
        if (verdicts.get(file) === 'FAIL') result.failing.push(full);
        else result.passed += 1;
      }
    }
  } finally {
    await closeWarmLog(log);
  }
  if (result.passed === 0 && result.failing.length === 0 && result.error === null) result.error = 'no_results';
}

// The notice — one per (source, item, reason, cause), so CTM's delivery dedupes a set that
// keeps failing on the same tree. No `submittedBy.session`, no notice.
function buildWarmAttention(job, warm, record, deps) {
  const session = sessionOfJob(job);
  if (!session) return null;
  const attentionLib = deps.attention || require('../attention');
  const total = warm && Array.isArray(warm.delta) ? warm.delta.length : record.failing.length;
  const detail = `warm run: ${record.failing.length} of ${total} test file(s) this job's predicted tree needs failed on ${String(warm.tree).slice(0, 12)}: ${record.failing.join(', ')}`;
  return attentionLib.buildAttention({
    session,
    source: 'landing',
    item: job.id,
    reason: WARM_REASON,
    cause: `${warm.tree}|${record.failing.join(',')}`,
    detail,
    next_step: 'fix the failing test file(s) on the branch before this job reaches the head',
    continues_when: WARM_CONTINUES_WHEN,
  });
}

function sessionOfJob(job) {
  return job && job.submittedBy && job.submittedBy.session ? job.submittedBy.session : null;
}

// The result record is a SEPARATE top-level key — `sweep` rewrites `job.warm` wholesale and
// would erase anything stored inside it. `job.state` and `job.hold` are never touched here.
function recordRun(args, result, deps) {
  const job = args.job || {};
  const warm = job.warm || {};
  const record = {
    tree: warm.tree === undefined ? null : warm.tree,
    jobTip: warm.jobTip === undefined ? null : warm.jobTip,
    ran: Boolean(result.ran),
    passed: Number(result.passed) || 0,
    failing: Array.isArray(result.failing) ? result.failing : [],
    skipped: Number(result.skipped) || 0,
    seconds: Number(result.seconds) || 0,
    error: result.error || null,
    at: queue.nowIso(),
  };
  const patch = { warmRun: record };
  if (record.failing.length && record.error === null) {
    const attention = buildWarmAttention(job, warm, record, deps);
    if (attention) patch.attention = attention;
  }
  try {
    queue.updateJob(args.root, job.id, patch);
  } catch (error) {
    /* REPORT: the queue write is the run's only durable output — a failure is reported and the run
       still settles (nothing waits on it) */
    progressLine(deps, `warm run: could not record job ${job.id} (${messageOf(error)})`);
  }
  return record;
}

// Single flight, the `train-async.js` model — a module-level in-flight record, a
// promise that never rejects, its own AbortController chained to an optional caller signal, and an
// unrefed poll that aborts when the job is no longer worth warming.
let runRecord = null;
let settledPromise = Promise.resolve();

function runInFlight() {
  return runRecord !== null;
}

// Never rejects: `land.js`'s drain loop awaits this in its `finally`.
function runSettled() {
  return settledPromise;
}

function abortRun() {
  if (runRecord) runRecord.controller.abort();
  // The SAME entry point yields the precompute — the runner calls this before it leaves the
  // drain loop (and on a hand-off), so a warm lint never outlives the run it was warming for.
  warmLint.abortWarmLint();
}

// The poll's predicate: the job left `queued`, its tip moved under the plan, or someone asked it to
// stop. Read through `queue.readJob` so a torn-down job file is simply "keep going" (the next tick).
function worthWarming(root, job, expectedTip) {
  try {
    const current = queue.readJob(root, job.id);
    if (!current) return false;
    // A stale `preempt` on a queued job is MOOT (`stop.js#isMootPreempt`) — the next take clears
    // it and runs the job — so it is NOT a reason to stop warming. A `cancel`/`requeue` still is.
    const blocked = Boolean(current.stopRequest) && !isMootPreempt(current.stopRequest, current.state);
    return current.state === 'queued' && current.tip === expectedTip && !blocked;
  } catch (error) {
    /* expected: a job file mid-rename — the next tick reads again */
    return true;
  }
}

function startRun(args, deps = {}) {
  if (runRecord) return false;
  const controller = new AbortController();
  const caller = deps.signal;
  if (caller) {
    if (caller.aborted) controller.abort();
    else caller.addEventListener('abort', () => controller.abort(), { once: true });
  }
  const expectedTip = args.job ? args.job.tip : null;
  const watch = setInterval(() => {
    if (controller.signal.aborted) return;
    if (!worthWarming(args.root, args.job, expectedTip)) controller.abort();
  }, runPollMs(deps.env));
  if (typeof watch.unref === 'function') watch.unref();
  const record = { controller };
  runRecord = record;
  settledPromise = Promise.resolve()
    .then(() => runDelta({ ...args, signal: controller.signal }, deps))
    .catch((error) => {
      /* REPORT: runDelta does not throw, but the settle path must be total — a throw here is the run's
         own `error`, never an unhandled rejection in a process whose job is to keep draining */
      return { ran: false, passed: 0, failing: [], skipped: 0, seconds: 0, error: messageOf(error) };
    })
    .then((result) => recordRun(args, result, deps))
    .then(() => {
      clearInterval(watch);
      if (runRecord === record) runRecord = null;
    });
  return true;
}

// Started from INSIDE `sweepOnce`, after the records are written — there is no call site in
// `bin/land.js`. The FIRST job that is not the head, whose Δ fits the budget, whose plan is bound to
// the job's own tip, and which has no run for this predicted tree yet.
function maybeStartRun(ctx, workdir, config, runnable, jobs, deps) {
  if (!runEnabled(deps.env)) return false;
  if (runRecord) return false;
  const headId = Array.isArray(runnable) && runnable.length ? runnable[0] : null;
  const budget = warmRunBudget(deps.env);
  for (const candidate of jobs) {
    // The sweep's own `jobs` array was read BEFORE the records were planned, so the decision is made
    // on the PERSISTED record (`writeWarm` never mutates the object it was handed).
    const job = candidate && candidate.id ? (queue.readJob(ctx.root, candidate.id) || candidate) : candidate;
    if (!job || job.id === headId) continue;
    const warm = job.warm;
    if (!warm || !Array.isArray(warm.delta)) continue;
    if (warm.delta.length < 1 || warm.delta.length > budget) continue;
    if (warm.jobTip !== job.tip) continue;
    if (job.warmRun && job.warmRun.tree === warm.tree) continue;
    return startRun({ cwd: workdir, root: ctx.root, job, config }, deps);
  }
  return false;
}

module.exports = {
  WARM_DEPTH_DEFAULT,
  // The decider, exported so the one-graph-per-launcher bound is tested.
  makeDecider,
  WARM_MAX_TESTS_DEFAULT,
  // The own-set budget (its env override reads as the same constant).
  WARM_IMPACT_MAX_FILES,
  warmImpactMaxFiles,
  impactToken,
  enabled,
  runEnabled,
  warmRunBudget,
  predict,
  checkout,
  plan,
  sweep,
  // The ONE pass, exported for the child entry (`bin/land-warm-sweep.js`) — the runner reaches
  // it through `lib/landing/warm-child.js`, which spawns that entry instead of calling it in-process.
  sweepOnce,
  // The once-per-process "no test contracts" notice's test seam (see `noContractsNoticed`).
  _resetNoContractsNotice,
  // The run half, its single-flight state and its notice.
  runDelta,
  runInFlight,
  runSettled,
  abortRun,
  // The `land status` row suffix — the renderer lives with the record's shape so the two
  // cannot drift (`bin/land.js` is at its file-size freeze and only calls it).
  warmSuffix,
};

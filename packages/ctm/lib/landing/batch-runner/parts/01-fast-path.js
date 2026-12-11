'use strict';
const S = require('../state');
// The queue-side publication hold. Required here rather than wired through
// `init/01.js` — the take is the only caller, and the edge is acyclic (publication-hold-queue.js
// reaches only env-flags, the marker reader and program/publication-hold).
const publicationHoldQueue = require('../../publication-hold-queue');
// The ledger's ONE document normalizer + path rule, for the take-time SYNC re-read below.
// (The module is already in memory through `publication-hold-queue`, so this adds no load edge.)
const holdLedger = require('../../publication-hold-ledger');
const BATCH_WAIT_POLL_MS = 2000;
const ADMIT_MAX = 16;



function configure(next) {
  S.deps = { ...S.deps, ...next };
  S.batchReconcile.configure(S.deps);
}

// The window for the NEXT train, decided BEFORE anything is marked `in_progress`.
async function chooseWindow(ctx, targetTip) {
  const batchConfig = batchConfigOf(ctx);
  // The ids this pass must not draw — the jobs whose lane the EM has put under
  // a publication hold. Read ONCE here and handed to the take through `ctx`, so a pass reads each lane
  // marker exactly once (`publication-hold-queue.js#heldJobIds`), and the window is sized against what
  // the take can really draw rather than against a held backlog.
  const heldIds = await publicationHeldIdsForPass(ctx);
  const runnable = S.queue.peekRunnable(ctx.root, { targetTip, exclude: heldIds });
  // The window is the
  // persisted counter, filled up to `landing.batch.max` when there is a backlog to cover and clamped
  // to `max` otherwise (`window.effectiveWindow`, PURE — the persisted counter stays the floor and the
  // clamp still applies, so a config the operator lowers takes effect on the next train).
  //
  // The fill is conditional on the verdict `bumpWindow` recorded, so a FAIL
  // shrinks the NEXT train instead of being refilled from the backlog.
  const stored = S.landingWindow.readWindow(ctx.root);
  let window = S.landingWindow.effectiveWindow({
    persisted: stored.size,
    max: batchConfig.max,
    runnableCount: runnable.length,
    lastVerdict: S.landingWindow.readWindowVerdict(ctx.root),
    // The fill's ceiling is the MEASURED optimum k* over the last
    // 50 member outcomes — `null` (no ceiling below `max`) when the sample is thinner than ten
    // outcomes or `LAND_KSTAR=0`. The read is async for the same reason `land stats`' is (sync fs
    // under lib/ is main-thread-lint territory).
    //
    // The ceiling is `effectiveKCap`, not
    // `measuredKStar` — when the wide train has measured LESS efficient than the serial one over the
    // trailing 72 h (both classes at least ten samples), it returns the serial 1 whatever k* says
    // ("separate again"). `LAND_KSTAR_EFFICIENCY_CAP=0` restores `measuredKStar` exactly.
    kStar: await S.stats.effectiveKCap(ctx.root, batchConfig.max),
  });
  // A job whose tip is proven or whose tree is cached lands ALONE,
  // exactly as today, and is never a batch member.
  const head = runnable.length ? S.queue.readJob(ctx.root, runnable[0]) : null;
  // A QUARANTINE job lands ALONE. Its commit is a one-row ledger change
  // (`auto-quarantine.js#buildQuarantineCommit`), so batching it with strangers only delays the red
  // it exists to un-stick (measured p90 280 s behind a normal train). Checked BEFORE the proven/cached
  // fast path, so a quarantine head needs no merge/proof probe at all.
  if (head && window > 1 && head.kind === 'quarantine') {
    S.deps.progress(`job ${head.id}: quarantine — landing alone, never a batch member`);
    window = 1;
  }
  // A quarantine job is never a NON-head batch member either. `windowFill` draws the head then the
  // runnable jobs up to `window`; if one of those would be a quarantine, stop the window just BEFORE it
  // so it is the head of the very next take and lands alone then.
  if (window > 1 && runnable.length > 1) {
    const behind = runnable.slice(1, window)
      .findIndex((id) => { const job = S.queue.readJob(ctx.root, id); return Boolean(job) && job.kind === 'quarantine'; });
    if (behind !== -1) window = behind + 1;
  }
  if (head && window > 1 && fastPathApplies(ctx, ctx.cwd, batchConfig.config, head)) {
    S.deps.progress(`job ${head.id}: proven or cached — landing alone, never a batch member`);
    window = 1;
  }
  // `landing.batch.waitSeconds` — how long a lone job waits for company before gating
  // alone. 0 (the default) never waits.
  if (batchConfig.waitSeconds > 0 && window > 1 && runnable.length === 1) {
    const deadline = Date.now() + batchConfig.waitSeconds * 1000;
    let company = runnable.length;
    while (Date.now() < deadline && company < 2) {
      await S.deps.delay(BATCH_WAIT_POLL_MS); // eslint-disable-line no-await-in-loop
      company = S.queue.peekRunnable(ctx.root, { targetTip, exclude: heldIds }).length;
    }
    if (company < 2) S.deps.progress(`job ${S.queue.peekRunnable(ctx.root, { targetTip, exclude: heldIds })[0] || '?'}: waited ${batchConfig.waitSeconds}s for company; gating alone`);
  }
  return window;
}

// The fast-path question, asked BEFORE a job can become a batch member — is this
// tip already proven or is its train tree already carrying a cached PASS? The
// decisions mirror `runJobInner`'s (the proof store first, then the tree-keyed verdict cache) so the
// fast path and the real path can never disagree about which job lands alone.
function fastPathApplies(ctx, workdir, config, job) {
  if (!job || !config) return false;
  let base;
  try {
    base = S.revParse(workdir, S.deps.branchRef(config.target));
  } catch (error) {
    /* REPORT: an unreadable target is `runJobInner`'s refusal to make, not the scheduler's */
    return false;
  }
  const merged = S.mergeTree(workdir, base, job.tip);
  if (merged.conflicts.length) return false;
  if (S.gate.readCachedVerdict(ctx.root, merged.tree, S.gatesHash(config.gates))) return true;
  if (!S.isAncestor(workdir, base, job.tip)) return false;
  return Boolean(S.proof.proofChain(workdir, ctx.root, {
    base, tip: job.tip, gatesHash: S.gatesHash(config.gates),
  }).ok);
}

// The switch, on in source (`!== '0'`), read per call. `LAND_PROVEN_FIRST=0` restores today's
// take and today's fast-path routing byte for byte.
function provenFirstEnabled() {
  return S.boolFlag('LAND_PROVEN_FIRST', true);
}

// The in-flight train's member ids, for the drain loop's liveness record (`land cancel` targets
// them), or null when no train is in flight.
function trainJobIds() {
  return S.trainAsync.jobIds();
}

// The draw's ceiling. `intFlag` parses a number, not an integer, so a non-positive, fractional or
// unparseable value falls back to the default — a ceiling of 0 would admit nothing and put every
// provable job back behind the gate-first path this rule exists to keep it out of.
function admitMax() {
  const value = S.intFlag('LAND_ADMIT_MAX', ADMIT_MAX);
  return Number.isInteger(value) && value >= 1 ? value : ADMIT_MAX;
}

// Is this `kind: 'sync'` job CLEAN — its tip origin's own
// current tip, merging cleanly onto a main the fence already covers? The predicate itself lives with
// the sync job's own module (`sync-cli.cleanSyncApplies`), which is also where the push half lives, so
// the take and the landing route ask ONE question; this only supplies the workdir the take has (the
// runner's own cwd) and the runner's `branchRef`.
function syncFastPathApplies(ctx, config, job) {
  return S.syncCli.cleanSyncApplies({ cwd: ctx.cwd, config, job, branchRef: S.deps.branchRef });
}

// The cheap half of `admissionFacts` (merge-first.js), for the take. The fast-path question comes
// first — it is one lookup and one merge-tree probe, and it is the whole answer for a tip whose train
// the target has not moved under — then the proof chain for the job's own commits. A `kind: 'sync'`
// publish proves nothing (its work is a push, not a commit) but it can still be CLEAN, and the take sends
// a clean one down the merge-first route; a conflicting or stale one keeps the `sortOrder` place at the
// head of the queue.
function provableJob(ctx, config, job) {
  if (!job || !job.tip) return false;
  // A CLEAN sync job is provable — its own commits are
  // origin's, already published, so it needs no proof chain of its own. Everything except the proof
  // half is the same question, and the sync half is asked in one place.
  if (job.kind === 'sync') return syncFastPathApplies(ctx, config, job);
  // A job whose admission lint stayed inconclusive past the retry bound goes to the gate-first window.
  if (S.mergeFirst.inconclusiveExhausted(job)) return false;
  // Under land-first, admission no longer requires a proof chain,
  // so EVERY non-sync job with a tip is provable and the draw takes it. Admission keeps the refusals
  // that are still refusals — a conflict, an unbuildable merge — and hands those members to the
  // gate-first path itself (`admitTrain`'s `toGateFirst`), which is where admission leaves them.
  if (S.landFirst.landFirstEnabled() && S.mergeFirst.admissionEnabled(config)) return true;
  try {
    if (fastPathApplies(ctx, ctx.cwd, config, job)) return true;
    const base = S.revParse(ctx.cwd, S.deps.branchRef(config.target));
    // `jobId` is what makes a member of a PASSed gate-first train PROVABLE — its proof
    // is the cover that train left (`proof.js#proofChain`'s `via:'cover'`), and this predicate is the
    // draw's own answer to "would merge-first admit this job?" (its sibling `admissionFacts` asks the
    // same question with the same argument). Without it the members this draw exists for would look
    // unproven, be held out of the take, and re-enter the gate — the double gate this change removes.
    return Boolean(S.proof.proofChain(ctx.cwd, ctx.root, {
      base, tip: job.tip, gatesHash: S.gatesHash(config.gates), jobId: job.id,
    }).ok);
  } catch (error) {
    /* REPORT: an unreadable tip or target is the job's own refusal to make, not the take's — the job
       keeps its place in the queue and the gate-first path surfaces it under its own error code */
    return false;
  }
}

// The take's proven-first options, or `{}` — today's take, byte for byte — when the flag is off or the
// policy is unreadable. The whole object is built HERE so `bin/land.js`, which is at its size freeze,
// adds nothing at all to the call. STILL SYNC: its callers include unit tests that read it as a value,
// and the one production caller (`bin/land.js`'s drain loop) has already awaited `chooseWindow` for the
// very same pass — which is where the marker read happens (`publicationHeldIdsForPass`).
function takeOptions(ctx) {
  const options = provenFirstEnabled() ? provenFirstOptions(ctx) : {};
  // While a gate-first train is in flight, a second gate-first draw WAITS —
  // `trainAsync.takeHold` owns which ids that is and why, and hands back `null` when no train is running.
  const hold = S.trainAsync.takeHold(ctx, options.provable || null);
  const drawn = hold ? { ...options, exclude: hold } : options;
  // A job a HELD lane queued before the hold was set is never drawn into a
  // train — and so never auto-published — until the EM releases the hold.
  const held = publicationHoldExclude(ctx);
  if (!held.length) return drawn;
  const exclude = new Set(drawn.exclude instanceof Set ? drawn.exclude : (Array.isArray(drawn.exclude) ? drawn.exclude : []));
  for (const id of held) exclude.add(id);
  return { ...drawn, exclude };
}

// THIS pass's publication-held ids, as `chooseWindow` read them — the handoff between the two
// halves of one take, and the reason a pass reads each lane marker exactly once. The slot is CONSUMED
// (cleared) so the value can never outlive the pass it belongs to. `[]` when there is no slot: a caller
// that reaches the take without a window (a unit test, a future caller) gets TODAY'S take, byte for
// byte — never a stale or half-read hold.
//
// Freshness at selection time: the pass reads the ledger ONCE (`publicationHeldIdsForPass`)
// and the draw happens LATER — after `chooseWindow`'s other awaits (`S.stats.effectiveKCap`, the
// optional `landing.batch.waitSeconds` poll) — so a hold the EM set, and whose `hold` stage the
// integrator acknowledged, in that window would be missed: the take would draw a job the ledger has
// just frozen. The fix is the smallest one that is provably correct: every write bumps the ledger
// document's monotonic `rev`, the pass records the `rev` it read, and HERE — synchronously, immediately
// before the draw — the ledger is re-read and its `rev` compared. Unchanged `rev` ⇒ no write landed ⇒
// the pass's ids are still exact; a changed `rev` ⇒ the held set is recomputed from the pass's
// own marker facts against the FRESH ledger.
//
// WHICH PROCESS. This is the `land` CLI / runner process, never CTM's server event loop, so the one
// sync fs read is allowed here (the rule the rest of this module's callers already follow). It goes
// through `lib/landing/state.js#readJsonSafe` — an ALREADY-exempted sync reader — so it adds no new
// main-thread sync site.
//
// WHY NOT THE OTHER OPTION (take the queue lock in the ledger WRITER and read the ledger inside the
// take's critical section): the writer is CTM's request path, so it would have to acquire a
// cross-process queue lock on the server's single event loop (blocking the loop for a lock it usually
// does not hold), and it would put the fix inside `lib/landing/queue-batches.js#takeNextBatch` — queue
// internals this change does not own. The `rev` re-read touches neither: it is one small file
// read in the process that already owns the draw, and it makes the same guarantee for the only fact
// that can change under the take (the ledger), which is what `publicationHoldExclude` consumes.
function publicationHoldExclude(ctx) {
  if (!ctx || typeof ctx !== 'object' || !Array.isArray(ctx.publicationHeldIds)) return [];
  const ids = ctx.publicationHeldIds;
  const facts = ctx.publicationHoldFacts;
  const revs = ctx.publicationHoldRevs;
  ctx.publicationHeldIds = null;
  ctx.publicationHoldFacts = null;
  ctx.publicationHoldRevs = null;
  if (!Array.isArray(facts) || !facts.length) return ids;
  const fresh = readHoldLedgersSync(revs);
  if (!fresh) return ids;
  return publicationHoldQueue.heldJobIdsFromFacts(facts, (rootPath) => fresh[rootPath], { now: Date.now() });
}

// The SYNC ledger re-read for the take, one document per root the pass read. `null` when the
// process offers no already-exempt sync reader (a caller that stubbed `state`); an unreadable/torn
// document normalizes to `{ok:false}` so the recompute fails closed for a known program member.
function readHoldLedgersSync(revs) {
  const readSync = S.state && typeof S.state.readJsonSafe === 'function' ? S.state.readJsonSafe : null;
  if (!readSync || !revs || typeof revs !== 'object') return null;
  const out = {};
  for (const rootPath of Object.keys(revs)) {
    out[rootPath] = rootPath ? holdLedger.ledgerDocument(readSync(holdLedger.ledgerPath(rootPath))) : { ok: false, programs: {} };
  }
  return out;
}

// The pass's held ids, read fresh and LEFT on `ctx` for `takeOptions` — together with
// the pass-start facts and ledger revisions the take re-checks. The candidate list is the queue's own
// `order` (only an id in it can be drawn), the policy is the one the take itself loads, and every
// uncertainty — an unreadable queue, an unreadable policy — is "nothing is held": today's take.
async function publicationHeldIdsForPass(ctx) {
  if (!ctx || typeof ctx !== 'object') return [];
  let jobs = [];
  let config = null;
  try {
    jobs = S.queue.readQueue(ctx.root).order.map((id) => S.queue.readJob(ctx.root, id)).filter(Boolean);
    config = S.loadTargetLandingConfig(ctx.cwd);
  } catch (error) {
    /* REPORT: an unreadable queue or policy — no pre-filter this pass (identical to `provenFirstOptions`) */
    return [];
  }
  const snapshot = jobs.length
    ? await publicationHoldQueue.heldPassSnapshot(jobs, { config })
    : { ids: [], facts: [], revs: {} };
  if (ctx && typeof ctx === 'object') {
    ctx.publicationHeldIds = snapshot.ids;
    ctx.publicationHoldFacts = snapshot.facts;
    ctx.publicationHoldRevs = snapshot.revs;
  }
  return snapshot.ids;
}

function provenFirstOptions(ctx) {
  let config;
  try {
    config = S.loadTargetLandingConfig(ctx.cwd);
  } catch (error) {
    /* REPORT: unreadable policy — no pre-filter this iteration; the job's own load enforces it */
    return {};
  }
  return { admitMax: admitMax(), provable: (job) => provableJob(ctx, config, job) };
}

// The members of a draw whose tip the FAST PATH already covers — read by `runTrain`,
// which settles them one at a time (see its note). A policy this process cannot read classifies
// nothing, so those members keep the gate-first path exactly as before — `runJobInner` refuses the job
// itself a moment later, with the error the operator needs to see.
function fastPathMembers(ctx, members) {
  let workdir;
  let config;
  try {
    workdir = S.deps.submitterWorkdir(ctx, members[0]);
    config = S.loadTargetLandingConfig(workdir);
  } catch (error) {
    /* REPORT: no worktree or no readable policy — nothing is classified as a fast-path member */
    return [];
  }
  return members.filter((member) => {
    const fresh = S.queue.readJob(ctx.root, member.id);
    if (!fresh || fresh.state !== 'in_progress') return false;
    // A `kind: 'sync'` publish is NEVER settled here: the take's predicate refuses it for the same
    // reason (`provableJob`), and its own retarget/blocked handling lives in the train path — settling
    // it through the proof fast path would skip that logic silently.
    if (fresh.kind === 'sync') return false;
    try {
      return fastPathApplies(ctx, workdir, config, fresh);
    } catch (error) {
      /* REPORT: a tip git cannot merge (rewound origin, a deleted ref) is the job's own refusal to
         make, never the train's — the member stays in `current` and meets it on its own gate */
      return false;
    }
  });
}

// The batch configuration, read fresh each iteration so a landing that changes it is
// honoured on the next train. A policy this process cannot read falls back to the serial defaults —
// `runJobInner` refuses the job itself a moment later, with the error the operator needs to see.
function batchConfigOf(ctx) {
  try {
    const config = S.loadTargetLandingConfig(ctx.cwd);
    return { max: config.batch.max, waitSeconds: config.batch.waitSeconds, config };
  } catch (error) {
    /* REPORT: unreadable policy — no batching this iteration; the job's own load enforces it */
    return { max: 1, waitSeconds: 0, config: null };
  }
}

// What a FAILED
// batch does next. PURE — one log, one selection, the batch's members and the batch's rounds in, one
// decision out — so every rule below is testable without a repository, a gate or a clock.
//
// `members` are `{ id, paths }` (the ids the queue uses, the paths `git diff --name-only <base>...<tip>`
// reported for each); `rounds` is `{ ejectUsed }`, read back off the members' `batch` records.
//
// The rules, in order:
//   * attribution switched off            -> bisect/disabled        (LAND_ATTRIBUTE=0)
//   * this batch already ejected once     -> bisect/second_failure  (this rule bounds the batch at one eject)
//   * a lint failure and no test file     -> bisect/lint            (lint is deterministic, never attributed)
//   * no test file named at all           -> bisect/no_failing_files (nothing to attribute)
//   * attribute() cannot place a failure  -> bisect/ambiguous       (`[]` is never a guess)
//   * attribute() names members           -> eject (every member: nothing left to re-gate)
//
// `failing` is what the LOG named (repo-root-relative), so the ejected job record and the batch's metric
// row carry the same files the gate printed.
//
// `failingFiles` is the caller's own list (the NEW failures the base rerun left after it
// took main's debt out, `triage.decideAfterTriage(...).newFailing`) and REPLACES the parsed list. Only
// the files base did not reproduce reach attribution — a file main is already red on can never blame a
// member. Omitted (every earlier caller, and every run with the flag off) the parsed list is used, so
// this function's rules are unchanged.
function decideFailedBatch({
  selection = null, logText = '', members = [], rounds = {}, attributeEnabled = true, failingFiles = null,
  lintNew = null, elimination = false, maxRounds = S.baseRed.maxBisectRounds(), root = null,
} = {}) {
  if (!attributeEnabled) return { action: 'bisect', reason: 'disabled' };
  // `root` (additive, landing-verifier defect) is the VERIFIED checkout the batch gated (`ctx.cwd`):
  // the identities/units this decision names are paths inside that repo, so they are spelled against it,
  // never this code's own tree. Omitted, both readers keep their pre-existing own-tree answer.
  const identitySet = S.failureIdentity.identitiesFromLog(logText, { root });
  // A gate transcript that names NO failure identity — no failing phase, no test, no lint — is
  // unreadable output, and there is nothing to eject, halve or land. The batch takes the existing
  // INCONCLUSIVE hold and is NEVER halved blind (a long re-gated batch is exactly what blind
  // halving on no evidence cost).
  //
  // This comes FIRST — "before any eject/halve/land decision" — so it outranks the `ejectUsed`
  // rule below: a batch that has already spent its one attribution round is still owed a REASON to
  // halve, and an unreadable log is not one.
  //
  // The route requires the log to BE a gate transcript (`[test-gate] >>> <phase>`, train.js's own
  // flag). A file with no gate header at all is not the gate's output — an empty file, a scratch
  // fixture, a truncated artifact — and "this is not a gate log" is not the claim it makes: that one
  // keeps the earlier no-evidence path rather than holding a job for 6 × 10 minutes over a file that
  // was never the gate's.
  if (!identitySet.readable && identitySet.sawGatePhase) {
    return { action: 'inconclusive', reason: 'unreadable', identities: [] };
  }
  if (rounds && rounds.ejectUsed) return { action: 'bisect', reason: 'second_failure' };
  const parsed = S.train.failedFilesFromLog(logText, { root });
  const failing = Array.isArray(failingFiles) ? failingFiles.slice() : parsed.tests.slice();
  const identities = identitySet.identities;
  if (!failing.length) {
    // Nothing to attribute: name WHY from the identities. A lint the base rerun classified as NEW is
    // this train's own (the culprit scan replaces the bisect); a failure that names neither
    // a test nor a lint is a PHASE identity (export-layout), bounded by the start cap like any
    // other bisect.
    const newLints = Array.isArray(lintNew) ? lintNew : [];
    if (identities.some((identity) => identity.kind === 'lint') && newLints.length) {
      return { action: 'bisect', reason: 'lint', identities };
    }
    if (identities.some((identity) => identity.kind === 'phase')) {
      return { action: 'bisect', reason: 'phase', identities };
    }
    return { action: 'bisect', reason: parsed.lint ? 'lint' : 'no_failing_files', identities };
  }
  const list = Array.isArray(members) ? members : [];
  const ejected = S.attribute.attribute(selection, failing, list);
  if (!ejected.length) {
    // An EMPTY attribution set cannot make progress by halving. The
    // rule table is in `base-red.js`; `elimination` is the caller's switch (`settleBaseRed` resolves it).
    return S.baseRed.ambiguousDecision({ identities, failing, rounds, elimination, maxRounds });
  }
  const ids = list.map((member) => member.id);
  const remaining = ids.filter((id) => !ejected.includes(id));
  return { action: 'eject', ejected, remaining, failing, identities };
}

// The runner's half of the base-red subtraction lives in base-red.js (`settleForBatch`);
// this binds the runner helpers it needs. `null` when the failure is not a test failure.
function settleBaseRedForBatch(ctx, args) {
  return S.baseRed.settleForBatch(ctx, args, {
    decideFailedBatch, memberPathsOf, attributeEnabled, progress: (message) => S.deps.progress(message),
  });
}

// The `attribute` contract: each member's changed paths, `git diff --name-only
// <base>...<tip>`. Three dots, so a member merged into a train that has moved past the target still
// reports what the MEMBER changed rather than what the train did. A diff this process cannot read
// (a missing object, a tip deleted under it) is `[]` — an unattributable member, never a fabricated
// path: `[]` sends attribution to `ambiguous`, which is the safe half of the decision.
function memberPathsOf(workdir, base, members) {
  return (Array.isArray(members) ? members : []).map((member) => {
    if (!member || !member.tip) return { id: member && member.id, paths: [] };
    let stdout = '';
    try {
      const res = S.runGitRaw(workdir, ['diff', '--name-only', `${base}...${member.tip}`]);
      if (res.status === 0) stdout = res.stdout;
    } catch (error) {
      /* REPORT: git could not be asked — the member is unattributable, and the decision falls back to bisect */
      stdout = '';
    }
    return {
      id: member.id,
      paths: stdout.split('\n').map((line) => line.trim()).filter(Boolean),
    };
  });
}

// On in source, off only when the operator says so. Read per FAIL (not at load time) so a
// long-lived runner and a test both see the environment the run was started with.
function attributeEnabled() {
  return S.boolFlag('LAND_ATTRIBUTE', true);
}
exports.configure = configure;
exports.chooseWindow = chooseWindow;
exports.fastPathApplies = fastPathApplies;
exports.provenFirstEnabled = provenFirstEnabled;
exports.trainJobIds = trainJobIds;
exports.admitMax = admitMax;
exports.syncFastPathApplies = syncFastPathApplies;
exports.provableJob = provableJob;
exports.takeOptions = takeOptions;
exports.publicationHoldExclude = publicationHoldExclude;
exports.publicationHeldIdsForPass = publicationHeldIdsForPass;
exports.provenFirstOptions = provenFirstOptions;
exports.fastPathMembers = fastPathMembers;
exports.batchConfigOf = batchConfigOf;
exports.decideFailedBatch = decideFailedBatch;
exports.settleBaseRedForBatch = settleBaseRedForBatch;
exports.memberPathsOf = memberPathsOf;
exports.attributeEnabled = attributeEnabled;

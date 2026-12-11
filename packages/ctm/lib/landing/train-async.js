'use strict';
// The gate-first train as a BACKGROUND, SINGLE-FLIGHT proof producer.
//
// The verifier is the model (`lib/landing/merge-first.js` `verifierTick`/`verifierSettled`, started by
// the drain loop and awaited only in its `finally`): a run is STARTED and never awaited by the admission
// loop, so the loop keeps drawing and admitting provable jobs while a gate works, and at most ONE
// run is in flight. The difference is what the run does with its verdict: a gate-first train that
// PASSes records a COVER proof for every member and puts the members back on the queue
// (`reason: 'train_proven'`) instead of fast-forwarding the target — they then re-enter merge-first
// admission on the target AS IT IS BY THEN and pay one lint pass and one CAS for the whole draw rather
// than a second gate (the decision table).
//
// Why this is its own module rather than a corner of `batch-runner.js`: that file's size ratchet
// (`lint/file-size.config.json`, 1500 lines) forbids the ~200 lines of new logic, and the alternative —
// a freeze-ledger entry — is a ratchet edit nobody is allowed to make. The train itself stays in
// `batch-runner.js` (it owns the gate, the bisection ladder and the settlement paths); this module owns
// the LIFECYCLE around it: the in-flight record, the single-flight rule, the `LAND_TRAIN_ASYNC` switch,
// the draw rule that keeps a second gate-first train waiting, and the proof-only settlement. The train is
// passed in as a seam, so this file requires nothing back and there is no cycle.

const queue = require('./queue');
const proof = require('./proof');
const landingWindow = require('./window');
const { revParseOrNull } = require('./git');
const { gatesHash } = require('./config');
const { boolFlag, intFlag } = require('../env-flags');
const stop = require('./stop');
const lease = require('./lease');
const trainClaim = require('./train-claim'); // The train's cross-process claim
const verifierClaim = require('./verifier-claim'); // The verifier's on-disk claim — how this draw learns a verify run is in flight
const state = require('./state'); // `pidIsAlive`, the same liveness test every claim module uses
// The speculative-depth decision this module's single-flight rule is
// bounded by. Depth 0/1 (the source default) leaves `tick`'s behaviour exactly as it was.
const speculation = require('./speculation');

let inFlight = null;

// The members a draw handed BACK while a
// gate-first train was already in flight (`reason: 'train_busy'`, in `tick` below). They are held out of
// every later draw until THAT train settles, and never by a timer: the requeue already refunded the start
// the draw consumed, so without the hold the loop takes the same member on the very next poll and hands it
// back again — three takes in four seconds spent the whole cap and failed both members `retry_exhausted`
// for work no gate ever judged. The hold is the PROCESS's own state, which is exactly the lifetime of the
// train that refused them: cleared when that train settles, in `start`'s own `.then` below, so it can
// never outlive the train it belongs to (a restarted runner has no train in flight and holds nothing).
let busyHeld = new Set();

// The members a draw handed BACK because a verifier run was in flight (`reason:
// 'verifier_owed'`, in `tick` below) — the same hold shape as `busyHeld`, for the same reason (the draw
// already took them once; without the hold the loop would take them again on the next poll and stack a
// second full gate on the box). Unlike `busyHeld` it is the VERIFIER's lifetime, not a train's: cleared
// by `takeHold` the moment no verifier run is in flight, so it can never outlive the run it belongs to.
let verifierHeld = new Set();

// The states a member can hold when a proof-only train settles and still be evidence of nothing about
// this run: another writer has given it a final answer.
//
// The literal that used to be
// here is DELETED — it was the canonical `TERMINAL_STATES` minus `parked_conflict`, read off the queue
// facade this module already requires (`:22`; the old "needs no reader of the queue's own vocabulary"
// note was simply wrong). The missing state was load-bearing: a member parked while the gate ran was
// not seen as settled, so the train recorded a PASS COVER for a job that had already left the queue
// (train-async.js:400).
const SETTLED_STATES = queue.TERMINAL_STATES;

// Is the train running RIGHT NOW a proof producer rather than a landing? True for exactly the
// life of a background train and read by `batch-runner.js`'s PASS branch. Single flight, so it can never
// describe two trains at once, and it is false on every synchronous path.
let producer = false;

// On in source (`!== '0'`), read per call, so `LAND_TRAIN_ASYNC=0` restores the awaited train for the
// rest of the process's life.
function enabled() {
  // ON by default: the async lifecycle is what the failing set was fixed against —
  // `queue-batches.js` no longer reaps the members of the train this runner is still gating
  // (`liveTrainJobIds`), which was the one reason priority order, pre-emption, bisection rounds and
  // member withdraw read differently with the train in the background. `LAND_TRAIN_ASYNC=0` restores
  // the awaited train for a caller that wants it.
  return boolFlag('LAND_TRAIN_ASYNC', true);
}

function proofOnly() {
  return producer;
}

// The PASS settlement for a train that is running RIGHT NOW as a proof producer — covers and a
// queue write, no ref moved — or null when this train is the ordinary awaited one, whose PASS
// `batch-runner.js` lands with its own CAS. The decision and the settlement live together here rather
// than at the call site, which is inside a function at its own size budget.
function proofOnlySettle(root, args) {
  if (!producer) return null;
  // Members re-admit only when main MOVED under the train; an unmoved target lands the train as before.
  const tip = args.config && args.built ? revParseOrNull(args.workdir, `refs/heads/${args.config.target}`) : null;
  if (tip && tip === args.built.base) return null;
  return settleProofOnly(root, args);
}

// The in-flight train as `{ trainId, jobIds, startedAt }`, or null. A COPY: the caller may hold it while
// the train settles underneath it.
function inFlightRecord() {
  if (!inFlight) return null;
  return { trainId: inFlight.trainId, jobIds: inFlight.jobIds.slice(), startedAt: inFlight.startedAt };
}

function busy() {
  return inFlight !== null;
}

// "a gate is running on this machine" — this process's own train, or one
// another LIVE process holds the on-disk claim for (a handoff's old train, still gating). Land-first
// allows ONE gate per machine, and the successor shares neither `inFlight` nor the lease with the
// runner that spawned it, so the claim is the only shared fact. `root` is optional: a caller that has
// no landing dir (a unit test of the pure lifecycle) gets today's answer.
function gateBusy(root) {
  if (inFlight) return true;
  return Boolean(root && trainClaim.foreignLive(root));
}

// ONE switch NAME, `LAND_BROKER_PRIORITY`, default ON in source. Read here through
// `lib/env-flags.js#boolFlag` (which re-exports the payload-listed `tools/lib-env-flags-core.js`) — NOT
// through `tools/test-admission-policy.js#brokerPriorityEnabled`. That module is host test-slot
// infrastructure and is deliberately absent from the create-memda payload
// (`packages/installer/lib/build-surface.js` ROOT_RUNTIME_FILES lists `tools/lib-env-flags-core.js`, not it),
// while THIS file IS in that closure: a payload file may only relative-load another payload file
// (`tools/setup.js#resolveRelativePayloadPath`), so a `../../../../tools/test-admission-policy` load here fails
// the `create-memda-template` pre-commit check. The admission policy keeps `brokerPriorityEnabled` as ITS
// canonical reader of the same name; this module's canonical reader is `boolFlag`, whose falsy set
// (`'0'`/false/no/off) is the `value !== '0'` polarity — so `LAND_BROKER_PRIORITY=0` restores
// today's behaviour exactly, with exactly one switch name and one default.
function brokerPriority() {
  return boolFlag('LAND_BROKER_PRIORITY', true);
}

// How long ONE gate-first train gate may hold the machine against a due verifier before the
// verifier stops deferring to it (read by `verifierGateOverride`).
//
// MEASURED, not chosen (read-only over the landing store `.git/landing/metrics/*.jsonl`). The gate
// duration is BIMODAL: a fast mode (a cached/proof train, tens of seconds to a few minutes) and a slow
// mode (a full uncached gate, up to a few hours). The verifier's own full gate shows the same
// distribution — it is the same work.
//
// The bound is set at 3,000 s (50 min), BELOW the slow mode's high percentiles: it never trips the fast
// mode and fires for the slow tail. A gate can hold the machine past this bound while still never redding
// the fence, so the threshold-free fence-red override is the primary fix and this bound is the
// honest backstop for a gate that never reds the fence. Do NOT change this silently — the value is a
// measurement.
const LAND_VERIFIER_STARVATION_MS = 3_000_000;

// The age of the gate-first train gate in flight (this process's own, or a foreign live claim's), in ms,
// or `null` when none is. Read-only; never throws (a torn claim is "unknown" → `null`).
function gateAgeMs(root, now = Date.now()) {
  const record = inFlightRecord();
  const since = record ? record.startedAt : (root && trainClaim.foreignLive(root) || {}).since;
  const at = since ? Date.parse(since) : NaN;
  return Number.isFinite(at) ? Math.max(0, now - at) : null;
}

// Has the in-flight train gate held the machine past the measured bound?
function gateStarved(root, now = Date.now()) {
  const age = gateAgeMs(root, now);
  return age !== null && age >= LAND_VERIFIER_STARVATION_MS;
}

// The override that lets a DUE verifier through the `gate_busy` refusal — or `null` while the
// train gate's claim on the machine is still honest. `'fence_red'`: the fence records a FAIL
// hold or a FAIL verdict, so no train gate can make it green — no threshold, the incident's exact case.
// `'starved'`: the in-flight gate has run past `LAND_VERIFIER_STARVATION_MS`. Read-only.
// This function OWNS the `LAND_BROKER_PRIORITY` check — with the switch off it is `null` in every
// case, so a caller never has to remember to read the switch itself.
function verifierGateOverride(ctx) {
  if (!brokerPriority()) return null;   // One switch, default ON in source
  const observation = ctx && ctx.root ? require('./fence-status').readFenceState(ctx.root) : null;
  if (observation && (observation.lastVerdict === 'FAIL' || (observation.holdReason !== null && observation.holdReason !== undefined))) return 'fence_red';
  return gateStarved(ctx && ctx.root) ? 'starved' : null;
}

// How many gate-first trains this process may run at once. The answer is 1 in
// every configuration this module can honour TODAY: a depth is spent on trains that are CHAINED
// (train i built on the merged result of trains 1..i-1 and landed strictly in order), and the base
// chaining belongs to the admissions half — `lib/landing/batch-runner.js` builds a train and owns its
// base — which is not a seam this module may reach into. A caller that HAS such a
// capability passes `chained: true`, and then the depth is whatever `speculation.effectiveDepth`
// allows: 0/1 (the source default) → 1, above a cleared bar → the configured depth, below it → 1.
//
// The guard is deliberately here rather than at the flag read: a box with `LAND_SPECULATIVE_DEPTH=4`
// and no chaining seam must run ONE train and say so, never four trains off one base (safe against the
// CAS, but not "landed strictly in order").
function trainLimit({ chained = false, depth = speculation.configuredDepth(), hitRate = null, minHit = speculation.minHit() } = {}) {
  if (!chained) return 1;
  return Math.max(1, speculation.effectiveDepth({ depth, hitRate, minHit }));
}

// The sentence the loop prints when a draw finds a train already in flight: unchanged at limit 1, and
// explicit about a configured depth this box cannot spend.
function busyLine(jobIds) {
  const limit = trainLimit();
  if (limit > 1) return `a gate-first train is already in flight — ${jobIds.length} member(s) requeued`;
  if (speculation.configuredDepth() > 1) {
    return `a gate-first train is already in flight — ${jobIds.length} member(s) requeued (LAND_SPECULATIVE_DEPTH=${speculation.configuredDepth()} is not spendable here: no chained-train seam)`;
  }
  return `a gate-first train is already in flight — ${jobIds.length} member(s) requeued`;
}

function jobIds() {
  return inFlight ? inFlight.jobIds.slice() : null;
}

// The drain loop's reason to keep its lease — a train in flight is this runner's own work, exactly
// as the verifier's run is, so the loop must not release the lease while it waits on it. `tip` is the
// loop's ANNOUNCE-ONCE key (it announces a verifier tip once per tip); a train's is its id, so the loop
// says "a train is in flight" once per train and not on every poll. `line` is that sentence.
function idle(root) {
  const record = inFlightRecord();
  // A train another LIVE process still gates is the same "not done" for the loop — without
  // this the successor would release its lease the moment its own draw came up empty and the queue
  // would be unserved for the rest of the old train's gate, which is the whole cost this exists to
  // remove. `root` is optional so the pure lifecycle can still be driven with no landing dir.
  if (!record) {
    const foreign = root ? trainClaim.foreignLive(root) : null;
    if (!foreign) return null;
    const ids = Array.isArray(foreign.jobIds) ? foreign.jobIds.slice() : [];
    return {
      kind: 'train',
      trainId: foreign.trainId,
      jobIds: ids,
      tip: foreign.trainId,
      line: `idle: a handoff's train is still gating (${ids.length} member(s), pid ${foreign.pid}); this runner keeps the lease and takes admission work`,
    };
  }
  return {
    kind: 'train',
    trainId: record.trainId,
    jobIds: record.jobIds,
    tip: record.trainId,
    line: `idle: a gate-first train is in flight (${record.jobIds.length} member(s)); new jobs are taken as they arrive`,
  };
}

// The in-flight train's promise, or null — awaited only in the drain loop's `finally`, next to
// `verifierSettled()`.
function settled() {
  return inFlight ? inFlight.promise : null;
}

// Start ONE train. `run()` is the caller's train (which reads the loop's own abort signal); while one is
// in flight a second call starts nothing and `false` says so.
//
// The train also takes the CROSS-PROCESS claim under `root`, carrying this
// runner's live lease `token` — the one fact a successor (which never shares `inFlight`) can see. A
// claim another LIVE process already holds refuses the start outright (nothing is written, `false`), so
// two trains can never gate at once even if the caller's own `gateBusy` read raced this call.
//
// The returned promise NEVER rejects: the train has its own failure codes and an escaping rejection here
// would be an unhandled rejection in a process whose whole job is to keep draining. A throw is reported as
// `{ error }` — the shape the loop prints for a failed train — and the record is cleared either way, so
// the next draw is free to start a train.
function start({ trainId, jobIds: ids = [], run, root = null, token = null, base = null }) {
  if (inFlight) return false;
  const members = Array.isArray(ids) ? ids.slice() : [];
  if (root && token && !trainClaim.acquire(root, { token, trainId, jobIds: members, base })) return false;
  const record = { trainId, jobIds: members, startedAt: new Date().toISOString(), promise: null };
  record.promise = Promise.resolve()
    .then(() => run())
    .catch((error) => {
      /* REPORT: a train that threw is not a verdict about its members — the failure is returned to the
         loop's own awaiter (which reports it), and the queue is left for the next take to decide */
      return { error: { code: typeof error.code === 'string' ? error.code : 'internal_error', message: error.message } };
    })
    .then(async (result) => {
      if (inFlight === record) inFlight = null;
      // The members this train refused are free again the moment it settles — the hold is the
      // train's own, never a clock's, so nothing here waits or polls. (`!inFlight` and not the record's
      // own identity: the record is cleared above only for the train that is still the current one.)
      if (!inFlight) busyHeld = new Set();
      // The drain loop takes again while this train is in flight, and its reap must tell these
      // members (a live train's own work) from a dead runner's leftovers. The record is cleared with
      // the train, so a member is reapable again the moment its gate is over.
      stop.setLiveTrain(inFlight ? inFlight.jobIds : null);
      // The on-disk claim goes with the train, in EVERY outcome (the `.catch` above folded a
      // throw into a result, so this half always runs). Awaited — `release` is the async half of the
      // claim module — and it never rejects, so this chain still settles with the train's own result.
      if (root) await trainClaim.release(root);
      return result;
    });
  inFlight = record;
  stop.setLiveTrain(record.jobIds);
  return true;
}

// The ONE way a draw is handed back when a gate is already running on this
// machine — this process's own train, or a claim another LIVE process holds (a handoff's old train). The
// sentence is `busyLine`'s: at the source default of one train it is exactly
// main's own text; a configured depth this box cannot spend says so instead: no gate judged these
// members, so the starts their take consumed come BACK (`refund: true`), and they are held out of every
// draw until that train settles (`busyHeld`, read by `takeHold` below) — the requeue that used to spin
// here is what spent the cap.
function refuseBusy(ctx, ids, inline, seams) {
  seams.progress(`batch ${ids[0]}: ${busyLine(ids)}`);
  queue.requeueHalf(ctx.root, inline.rest, { reason: 'train_busy', refund: true });
  for (const id of ids) busyHeld.add(id);
  return { started: false, trainId: null, jobIds: ids, settled: inline.settled };
}

// A verifier run is in flight, so this draw must NOT start the next gate-first train — the fix
// for the gate_busy starvation would otherwise put TWO full gates on a loaded box. The member
// sits out until the verifier settles (`verifierHeld`, read by
// `takeHold`), exactly as a train-busy member waits out its train; the start the take consumed comes back
// (`refund: true`), because no gate judged it. Its OWN reason word (`verifier_owed`, never `busyLine`'s)
// lets the drain loop — and a test — tell this apart from train-vs-train exclusion, which `gateBusy` still
// enforces unchanged.
function refuseForVerifier(ctx, ids, inline, seams) {
  seams.progress(`batch ${ids[0]}: a verifier is owed — ${ids.length} member(s) requeued so the verifier gets the machine`);
  queue.requeueHalf(ctx.root, inline.rest, { reason: 'verifier_owed', refund: true });
  for (const id of ids) verifierHeld.add(id);
  return { started: false, reason: 'verifier_owed', trainId: null, jobIds: ids, settled: inline.settled };
}

// May a verifier hold the machine against a train draw right now? TRUE while a verify run is in
// flight — this process's own OR another LIVE process's — which is exactly the on-disk verifier claim
// (`verifierTick`/`verifyOnce` take it BEFORE the run and release it when the run settles). Read here, not
// passed in as a seam, so the draw's own caller (`batch-runner.js`) needs no change and this module never
// requires merge-first (a cycle). Gated on the switch: `LAND_BROKER_PRIORITY=0` restores today's draw
// exactly (the draw never consults the claim). A caller with no landing dir (a pure-lifecycle unit test) → false.
function verifierOwed(root) {
  if (!brokerPriority() || !root) return false;
  const claim = verifierClaim.read(root);
  return Boolean(claim && typeof claim.pid === 'number' && state.pidIsAlive(claim.pid, process.kill));
}

// The drain loop's train call: `{ started, trainId }`, plus the members the admission
// seam already settled and the ids the gate half owns. `seams` is
// `{ admitInline, runGateFirst, progress }`, all owned by `batch-runner.js`.
//
//   * nothing left after admission → nothing starts; the loop takes again;
//   * `LAND_TRAIN_ASYNC=0` → the gate runs HERE, awaited, exactly as `runTrain` did;
//   * `tickDeps.once` (a `land run --once` pass) → the same, because that pass ends here and a
//     proof-only PASS needs one more draw to place its members;
//   * a train already in flight → this draw WAITS. Its members go straight back to the queue:
//     they are not that train's, and leaving them `in_progress` would strand them until a reap.
//     they go back with the start their take consumed REFUNDED and are then held out of every draw until
//     that train settles (`busyHeld`, read by `takeHold`) — the requeue alone let the loop take them
//     again on the very next poll, which is how the incident spent the whole cap in four seconds;
//   * otherwise → one background train, single flight, and the loop keeps drawing.
//
// EVERY path that runs a gate — the inline one above and the background one below — first
// asks `gateBusy(root)` (this process's train, or another LIVE process's claim) and takes the claim
// itself, so "one gate per machine" holds across processes and not only inside one process's `inFlight`.
async function tick(ctx, members, token, tickDeps, seams) {
  const signal = tickDeps ? tickDeps.signal : undefined;
  let inline;
  // An admission throw (a cancel's `stopped`, anything else) is settled here, never in the drain loop's exit `finally`
  // (lib/landing/admission-stop.js). While it runs the draw is ADMITTING, so a preempt does not stop it (stop.js).
  try { stop.setAdmitting(members.map((member) => member.id)); inline = await seams.admitInline(ctx, members, token, signal); } catch (error) { return require('./admission-stop').settleAdmissionThrow(ctx, members, error, seams); } finally { stop.setAdmitting(null); }
  const ids = inline.rest.map((member) => member.id);
  if (!inline.rest.length) return { started: false, trainId: null, jobIds: [], settled: inline.settled };
  // `tickDeps.once` is the drain loop telling us it STOPS after this call (`land run --once`). The gate
  // must then be awaited here: a proof-only PASS requeues its members for one more admission, and
  // an exit between the two would leave them `queued` with no runner to take them.
  if (!enabled() || (tickDeps && tickDeps.once)) {
    // The INLINE path takes the same cross-process claim as the
    // background train below. It used to run `runGateFirst` with no `gateBusy` check and nothing on
    // disk — the other half of the same fault: the successor of a handing-off runner saw no claim, so it
    // started its own gate while this one was still running, and two trains gated one machine.
    if (verifierOwed(ctx.root)) return refuseForVerifier(ctx, ids, inline, seams);
    if (gateBusy(ctx.root)) return refuseBusy(ctx, ids, inline, seams);
    const trainId = `train-${ids[0]}`;
    // Same rule as `start()`: no `root`/`token` (a pure-lifecycle caller, a unit test) means no claim to
    // take — the gate still runs, exactly as it did before.
    if (ctx.root && token && !trainClaim.acquire(ctx.root, { token, trainId, jobIds: ids })) {
      // Another LIVE process won the claim between the `gateBusy` read above and this write: the same
      // refusal, and the members go back the same way.
      return refuseBusy(ctx, ids, inline, seams);
    }
    try {
      const settled = [...inline.settled, ...(await seams.runGateFirst(ctx, inline.rest, token, signal))];
      return { started: true, trainId, jobIds: ids, settled };
    } finally {
      // The claim goes with the gate, on every path (a throw included), exactly as `start()`'s own
      // `.then` releases it for a background train. Awaited — `release` is the claim module's async half.
      if (ctx.root && token) await trainClaim.release(ctx.root);
    }
  }
  if (verifierOwed(ctx.root)) return refuseForVerifier(ctx, ids, inline, seams);
  if (gateBusy(ctx.root)) return refuseBusy(ctx, ids, inline, seams);
  const trainId = `train-${ids[0]}`;
  // The loop's controller is dropped the moment this tick returns, so its heartbeat can no longer abort
  // a BACKGROUND train. The train owns its own controller and reads the same stop predicate on the same
  // heartbeat cadence: a `land cancel` / urgent preempt on a member aborts every `runShell` it runs.
  const own = new AbortController();
  if (signal) { if (signal.aborted) own.abort(); else signal.addEventListener('abort', () => own.abort(), { once: true }); }
  const watch = setInterval(() => {
    if (own.signal.aborted) return;
    try {
      if (stop.shouldAbortTrain(ids.map((id) => queue.readJob(ctx.root, id)))) own.abort();
    } catch (error) {
      /* expected: a job file mid-rename or a torn-down test dir — the next tick reads again */
    }
  }, stopPollMs());
  if (typeof watch.unref === 'function') watch.unref();
  const started = start({ trainId, jobIds: ids, run: () => proofTrain(ctx, inline.rest, token, own.signal, seams).finally(() => clearInterval(watch)), root: ctx.root, token });
  if (!started) clearInterval(watch);
  return { started, trainId: started ? trainId : null, jobIds: ids, settled: inline.settled };
}

// The background train's stop-check cadence: the runner heartbeat's own, overridable for tests.
function stopPollMs() {
  const value = intFlag('LAND_TRAIN_STOP_POLL_MS', lease.LAND_HEARTBEAT_MS);
  return Number.isFinite(value) && value >= 50 ? Math.floor(value) : lease.LAND_HEARTBEAT_MS;
}

// The background train's body: PROOF-ONLY for exactly as long as it runs, so a PASS settles the members
// with covers and a queue write instead of a fast-forward. A FAIL is untouched — attribution,
// ejection and halving all still run, because a FAILED train is evidence a member needs.
async function proofTrain(ctx, members, token, signal, seams) {
  producer = true;
  try {
    return await seams.runGateFirst(ctx, members, token, signal);
  } finally {
    producer = false;
  }
}

// While a gate-first train is in flight, what a draw may NOT take. Returned as an
// id array for `queue.takeNextBatch`'s own `exclude`. Two sets, for two different reasons:
//
//   * the train's own members — `takeNextBatch` reaps every `in_progress` job back to `queued`
//     (`lib/landing/queue-batches.js`, `reason: 'runner_reaped'`) BEFORE it filters, so a draw that saw
//     them would pull them out from under the train gating them and put them at the FRONT of the queue;
//   * every runnable job with no proof — "a second gate-first draw waits". Without it the loop
//     would draw the same unprovable head on every poll and hand it to `tick`, which can only tell it to
//     wait: a busy poll writing one requeue row per iteration for the length of a 1–3 h gate.
//
// `isProvable(job)` is `batch-runner.js`'s `provableJob` (already bound to the target's policy), passed in
// rather than re-derived, so the draw and the take can never disagree about which job is provable. It is
// asked of the RUNNABLE jobs only (one merge-tree probe each, and only while a train is in flight).
// Everything not held out is drawn by the same code as before, so a provable job submitted mid-train is
// admitted while the gate runs and the window stays the ordinary window.
//
// `busyHeld` — the members `tick` handed back as `train_busy` — are held too, and for the same
// reason the train's own members are: the draw already took them once and the train refused them, so
// drawing them again would only take them again (and their start with them). That set is cleared when the
// train settles, so this is still exactly "what a draw may not take WHILE a train is in flight".
//
// With `LAND_PROVEN_FIRST=0` no predicate is injected (that flag turns the proof-first draw off), and the
// hold then keeps the train's own members and everything it refused — a draw the train cannot use is
// requeued by `tick` (`reason: 'train_busy'`) instead of being gated twice, and is not re-drawn until
// that train settles. Strictly less than today, where it would wait for the whole train anyway; the
// default path is the complete rule.
function takeHold(ctx, isProvable = null) {
  // `verifierHeld` is a verifier run's own lifetime, so it is dropped the moment no run is in
  // flight (a train's `busyHeld` is cleared by `start`'s own settle, below). `verifierOwed` is this
  // module's own read of the on-disk claim, so no caller change is needed. Absent (a pure-lifecycle caller,
  // a unit test with no landing dir) → today's answer.
  if (!verifierOwed(ctx && ctx.root)) verifierHeld = new Set();
  // The hold is "a gate-first train is in flight", and another LIVE process's claim is that
  // train too — the same test `tick` uses to refuse a draw its gate. Without this the successor would
  // take the very members `tick` just handed back, once per poll, for the length of the old train.
  const foreign = ctx && ctx.root ? trainClaim.foreignLive(ctx.root) : null;
  if (!inFlight && !foreign && !verifierHeld.size) return null;
  const exclude = new Set(inFlight ? inFlight.jobIds : []);
  if (foreign && Array.isArray(foreign.jobIds)) for (const id of foreign.jobIds) exclude.add(id);
  for (const id of busyHeld) exclude.add(id);
  for (const id of verifierHeld) exclude.add(id); // A draw `tick` handed back `verifier_owed`
  for (const id of queue.peekRunnable(ctx.root, {})) {
    if (exclude.has(id)) continue;
    if (typeof isProvable !== 'function' || !isProvable(queue.readJob(ctx.root, id))) exclude.add(id);
  }
  return [...exclude];
}

// What a PASSed PROOF-ONLY train does with its verdict — covers, and the queue.
//
// Why no ref moves: while this train ran, the admission loop kept landing other jobs on the target
// so the train's base is very likely gone and its own fast-forward would either lose the CAS or
// move the target under an admission that is mid-CAS. Instead every member gets a COVER keyed by
// (jobId, tip) — "this tip passed a gate over the train's base, and that base is an ancestor of the main
// being admitted onto" — and goes back to the queue as `train_proven`. The next draw admits them through
// merge-first on the target as it is by then: the cover is the proof chain's `via: 'cover'` acceptance, so
// the cost is one merged-tree lint pass for the whole draw plus one CAS, and no second gate (the
// decision table).
//
// The train's tree proof was recorded by the caller exactly as on the synchronous path, BEFORE this runs,
// so a member whose merged tree happens to be that same tree is a plain cache hit.
//
// The batch metric row is still written: the gate DID run and DID pass, and hiding it would make the
// scorecard blind to real gate time. `reason: 'train_proven'` says why no member landed here.
function settleProofOnly(root, {
  batchId, workdir, config, built, landingNow, logFile, gateSeconds, gateTelemetry, windowBefore, progress,
}) {
  const windowAfter = landingWindow.bumpWindow(root, 'PASS', config.batch.max).size;
  const at = queue.nowIso();
  const gatesHashValue = gatesHash(config.gates);
  // A base git cannot name reads as null: the cover is then one the chain will simply not accept, and the
  // member keeps its own gate-first path on the next draw instead of landing on a proof nobody can check.
  const baseTree = revParseOrNull(workdir, `${built.base}^{tree}`);
  const covered = [];
  for (const member of landingNow) {
    const fresh = queue.readJob(root, member.id);
    // A member stopped while the gate ran was dropped (and requeued) before this point, and a member
    // another writer settled is not this train's to settle either. The states this refuses are exactly
    // those — the job's state is NOT required to be `in_progress`: the drain loop's next draw takes every
    // `in_progress` job back to `queued` (its reap cannot tell a dead runner's leftover from a live
    // train's own members, which is why `takeHold` keeps those out of the draw), so `queued` is the
    // state a member of a running train is in for all but the first few milliseconds. Skipping it would
    // throw this PASS away and gate the member a second time.
    if (!fresh || SETTLED_STATES.includes(fresh.state)) continue;
    try {
      proof.recordCover(root, {
        jobId: member.id,
        // The tip the TRAIN proved — its own member record's, not the job file's, which a re-tip
        // during the gate may have moved to a commit this run never saw.
        tip: member.tip,
        train: built.train,
        base: built.base,
        baseTree,
        gatesHash: gatesHashValue,
        verdict: 'PASS',
        source: 'train-cover',
        seconds: gateSeconds,
        at,
        logPath: logFile,
      });
      covered.push(member.id);
    } catch (error) {
      progress(`batch ${batchId}: cover not recorded for ${member.id} (${error.code || 'error'}: ${error.message})`);
    }
    // Keep the requeue's reason in durable history, including members already reaped to queued.
    queue.updateJob(root, member.id, { state: 'queued', reason: 'train_proven' });
    queue.appendTransition(root, { jobId: member.id, from: fresh.state, to: 'queued', reason: 'train_proven' });
  }
  queue.recordBatchMetric(root, {
    batchId,
    members: landingNow.map((m) => m.id),
    verdict: 'PASS',
    reason: 'train_proven',
    covers: covered.length,
    gateSeconds,
    windowBefore,
    windowAfter,
    gate: gateTelemetry,
  });
  progress(`batch ${batchId}: gate PASS — proof-only train: ${covered.length}/${landingNow.length} member(s) covered and requeued for merge-first admission (no ref moved)`);
  return { jobs: [], bisect: null };
}

// The ADMISSION half of a train, split out of `runTrain` so the drain loop can await it
// inline (today's path, and `LAND_TRAIN_ASYNC=0`) or start the gate half as one background proof
// producer (below). Everything it does is a SETTLEMENT with no gate: the members the target already
// contains, the members merge-first can advance on a proof, and the members the fast path covers. Only
// what is left over needs a gate — `rest` — and the caller decides when that gate runs.
async function admitInline(ctx, members, token, signal, h) {
  const { settleContainedMembers, syncCli, mergeFirst, provenFirstEnabled, fastPathMembers, runSingle, deps } = h;
  const drawn = settleContainedMembers(ctx, members);
  const settled = [...drawn.settled];
  if (!drawn.remaining.length) return { settled, rest: [] };
  // Drawn `kind: 'sync'` members whose merge is CLEAN land through the merge-first route (lints
  // + one CAS, no gate); a conflicting, stale or unclean one keeps the gate-first path below.
  const syncStep = await syncCli.settleCleanSyncJobs(ctx, drawn.remaining, token, signal, deps);
  settled.push(...syncStep.settled);
  if (!syncStep.rest.length) return { settled, rest: [] };
  // Merge-first — an admitted member advances the target with no gate run at all and is
  // settled here; a member without a proof (or whose merged tree adds a lint failure) is untouched by
  // this call and takes the gate-first path exactly as before.
  const admitted = await mergeFirst.admitMembers(ctx, syncStep.rest, token, signal, deps);
  settled.push(...admitted.settled);
  if (!admitted.rest.length) return { settled, rest: [] };
  let current = admitted.rest;
  // A member the FAST PATH already covers is never a gate-first
  // batch member. Its own route (`runJobInner`: the proof store, then the tree-keyed verdict cache)
  // settles it with a lookup and one CAS and starts no process at all, while admitting it would buy the
  // train's merged-tree lint pass (its own 145–190 s) plus a train worktree for work that needs no
  // proof — strictly more expensive than the path the member already has.
  // So with proven-first on they are settled one at a time, BEFORE the gate-first train the remaining
  // members still need, and never as its members. A draw holding none of them is untouched.
  const fast = provenFirstEnabled() ? fastPathMembers(ctx, current) : [];
  if (fast.length) {
    const ids = new Set(fast.map((member) => member.id));
    current = current.filter((member) => !ids.has(member.id));
    for (const member of fast) {
      settled.push(await runSingle(ctx, member, token, signal)); // eslint-disable-line no-await-in-loop
    }
    if (!current.length) return { settled, rest: [] };
  }
  return { settled, rest: current };
}

module.exports = {
  admitInline,
  enabled,
  proofOnly,
  proofOnlySettle,
  busy,
  gateBusy,
  // The single-flight rule's own bound, and the sentence a waiting draw prints.
  trainLimit,
  busyLine,
  jobIds,
  idle,
  settled,
  start,
  inFlightRecord,
  tick,
  takeHold,
  settleProofOnly,
  // The verifier-starvation bound and the gate-age read, the `gate_busy` override
  // the verifier's own due-check consults, and the ONE broker-priority switch reader.
  LAND_VERIFIER_STARVATION_MS,
  gateAgeMs,
  gateStarved,
  verifierGateOverride,
  verifierOwed, // "a verify run is in flight" — the draw's own refuse-to-start test
  brokerPriority,
};

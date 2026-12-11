'use strict';

// The dependency factories
// lib/program/watchdog-wiring.js#startProgramWatchdog builds before it hands them to `createWatchdog` —
// the machine FACTS its readers answer with ((c)'s git divergence, (e)'s host-load sample) and
// the platform steps the tick is handed (the pool reconciler, the runner-liveness reader and
// the program batch: close rule + loop). They moved out of that file when it reached its cap;
// the call sites did not move and neither did the ORDER they are built in (one factory per site).
//
// Every reader they need arrives as an EXPLICIT argument — the server scope `S`, the program handle, the
// owner mutation, the router, the landing-queue reader, this process's peer deps and the CLI-only landing
// git reader the caller holds — so nothing here is a hidden global, and each factory is called once per
// `startProgramWatchdog` call, near the readers it replaced, so the episode state (`repoRootCache` /
// `divergenceSince`) keeps its old lifetime exactly.

const { createReconciler } = require('./reconcile');
const { programPoolEnabled } = require('./pool-flag');
const { createReadRunnerAlive } = require('./lane-evidence-readers');
const programBatch = require('./batch');
const programBatchLoop = require('./batch-loop');
const integrateModule = require('./batch-integrate');
const verdictModule = require('./batch-verdict');
// The restart-survival
// reconciler — the lane-resume step and the worker-restart-strand step, composed into
// the ONE `survivalStep` the tick calls. Built HERE (this module is not at a size cap), the deps read off
// `S` exactly as the other platform steps read theirs.
const { createLaneResumeStep } = require('./watchdog-lane-resume');
const { createLaneResumeCore } = require('./lane-resume-core');
// The HOME's liveness ask over the pool transport, wired into the resume step below. The module
// is dependency-light (its only require is `./staffing`) and already reached through watchdog-lane-resume
// (`isLaunchedRemote`), so this adds no new file to the test-reach closure.
const { remoteLaneLivenessTick } = require('./lane-remote-lifecycle');
const { toLaneRow, latestReports, listLanes } = require('./store-read');
// The launch-failure VERDICT (the same pure reader the board renders `blocked/launch_failed` from), so
// the tick's push below and the board's badge can never disagree about whether a lane never started.
const { laneLaunchFailure } = require('./lane-launch-failure');
const { createWorkerRestartStrandStep } = require('../worker-restart-strand');
const { canonicalMachineId } = require('../machine-identity-continuity');
// The ONE identity verdict the ledger echoes — `lane_machine_unknown` — is
// read from the SAME module the board badges with (lib/program/lane-machine.js), never re-spelled.
const { laneMachineUnknown } = require('./lane-machine');
// The stall window, read through the one flag module (tools/flag-lint.js) so the e2e
// can shorten it; unset is the production 600 000 ms the step's own default already is.
const envFlags = require('../env-flags');

/**
 * (c)/(e)'s machine facts: the checkout's git root (memoized — a `toplevel` failure is "no local
 * main to compare", not an error), the async `{ahead, since_ms}` divergence read, and the host-load
 * sample. All three are lazy readers; building the factory touches no filesystem and no git.
 * @param {object} args
 * @param {object} args.S the server boot scope (`_hostStats`)
 * @param {string} args.ctmRoot the checkout the repo root is resolved from (lib/program/watchdog-wiring.js#CTM_ROOT)
 * @param {{read:Function}} args.divergenceReader lib/program/main-divergence.js's reader
 * @param {{toplevel:Function}} args.gitReader lib/landing/git.js, passed IN rather than required here:
 *   main-thread-lint's `cliOnlyModules` reviews that CLI-only require per FILE
 *   (lib/main-thread-lint-exemptions.json), and lib/program/watchdog-wiring.js is the reviewed requirer,
 *   so the dependency travels as an argument and this module stays free of it
 * @returns {{repoRoot:Function, mainDivergence:Function, hostLoad:Function}}
 */
function createMachineFacts({ S, ctmRoot, divergenceReader, gitReader } = {}) {
  let repoRootCache;
  function repoRoot() {
    if (repoRootCache !== undefined) return repoRootCache;
    try {
      repoRootCache = gitReader.toplevel(ctmRoot);
    } catch {
      // expected: a source tree that is not a git checkout has no local main to compare — (c) is
      // silent there rather than wrong
      repoRootCache = null;
    }
    return repoRootCache;
  }

  // (c)'s duration state: the moment this process first saw local main ahead of origin/main, held
  // across ticks and cleared the moment the divergence ends (so the next episode is a NEW episode).
  let divergenceSince = null;

  // ASYNC and fork-free. `read()` resolves the same `ahead` from the same refs the
  // synchronous originStatus resolved — `refs/heads/<target>...refs/remotes/<remote>/<branch>` in one
  // brokered `rev-list --left-right --count` — and answers null for every "no evidence" case, so the
  // contract the core module reads (`{ahead, since_ms}|null`) is unchanged.
  async function mainDivergence() {
    const origin = await divergenceReader.read();
    const ahead = Number(origin && origin.ahead);
    if (!Number.isFinite(ahead) || ahead < 1) {
      divergenceSince = null;
      return null;
    }
    const at = Date.now();
    if (divergenceSince === null) divergenceSince = at;
    return { ahead, since_ms: divergenceSince };
  }

  function hostLoad() {
    const stats = S && S._hostStats;
    if (!stats || typeof stats.latest !== 'function') return null;
    const sample = stats.latest();
    if (!sample) return null;
    const load1 = Number(sample.load1);
    const cores = Number(sample.cores);
    if (!Number.isFinite(load1) || !Number.isFinite(cores) || cores <= 0) return null;
    return { load1, cores };
  }

  return { repoRoot, mainDivergence, hostLoad };
}

/**
 * The platform steps the tick is handed, built once per wiring call and in the order they were built
 * inline: the pool reconciler (only when flag is on — see the comment on the call site), the
 * landing-runner liveness reader, and the program batch's close rule + loop over the same core handle,
 * owner mutation and landing reader as every other program write.
 * @param {object} args
 * @param {Function} args.db `() => db` — the program (domain 'core') handle
 * @param {Function} args.store the ONE owner mutation `(op, args)`
 * @param {object} args.router the event router
 * @param {Function|null} args.readLandingJob the landing-queue reader the batch loop re-reads with
 * @param {Function} args.repoRoot `() => string|null` — this process's checkout (createMachineFacts)
 * @param {string} args.ctmRoot the fallback root when the checkout is not a git tree
 * @param {{selfInstanceId:*, sendToMachine:Function}} args.peerDeps the peer bundle (productionPeerDeps)
 * @returns {{reconcile:Function|null, readRunnerAlive:Function, closeDue:Function, runBatchLoop:Function}}
 */
function createPlatformSteps({ db, store, router, readLandingJob, repoRoot, ctmRoot, peerDeps, S, laneLiveness, getSession, sessionStatusFor } = {}) {
  // The POOL
  // RECONCILER, on the watchdog's existing tick. Built only when flag is on
  // (`programPoolEnabled()`, lib/program/pool-flag.js) — with the pool off there is no peer lane to
  // reconcile over, and `reconcileOnce` re-reads the flag at CALL time as well, so a flip mid-process
  // is honoured either way.
  //
  // Its deps are the same three surfaces every other program writer here uses: the core `db` getter,
  // the ONE owner mutation (`store`), and the peer transport the adopt path already sends through
  // (lib/program/peer-handlers.js#productionPeerDeps, so a reconciler send and an adopt send cannot
  // drift apart). It carries the process's own instance id and, on the home side, the EM session of
  // the program it is re-joining.
  const reconcile = programPoolEnabled()
    ? createReconciler({
      db,
      mutate: store,
      now: () => Date.now(),
      selfInstanceId: peerDeps.selfInstanceId,
      sendToMachine: peerDeps.sendToMachine,
    }).reconcileOnce
    : null;

  // The SAME landing root's RUNNER liveness, read beside the job record above — the
  // second half of "in flight", so a non-terminal job behind a dead runner stops exempting its lane
  // from the stall count. Both defaults are the production readers: the landing root is resolved from
  // the lane's repo root exactly as readLandingJob resolves it, and the verdict is the queue's own
  // lease summary (createReadRunnerAlive above documents the three answers and why only `false`
  // releases the lane).
  const readRunnerAlive = createReadRunnerAlive();

  // The program batch's close rule runs on the watchdog's EXISTING
  // tick — no second timer — with the same core handle and the same owner mutation as every other
  // program write here. A database with no core handle sweeps nothing rather than throwing.
  function closeDue(nowMs) {
    const handle = db();
    if (!handle) return [];
    return programBatch.closeDue(nowMs, { db: handle, mutate: store });
  }

  // The batch loop's deps, wired HERE (this module owns the live platform), so the watchdog core keeps owning no
  // batch logic and the server line stays the one call `startProgramWatchdog(S, router)`.
  //
  // WHY THE TWO FACTORIES ARE FUNCTIONS OF THE BATCH: `productionIntegrationDeps` captures its `env`
  // when it is BUILT, and the batch commit takes the machine-wide program gate slot ONLY when that env
  // carries `CTM_PROGRAM_BATCH_GATE=<batchId>` (tools/program-gate-slot.js, read by
  // tools/pre-commit-hook.sh). So the dep set is rebuilt per batch, with the stamp the loop built
  // (lib/program/batch-loop.js#depsForBatch), rather than shared with a stale env.
  //
  // The git root is THIS process's checkout (`repoRoot()`, the same answer as everywhere else here);
  // the landing queue the submitted job is read back from is `<that root>.git/landing` sibling — the
  // exact queue `deps.submitLanding` writes to, since `productionVerdictDeps` lands the batch through
  // this same `repoRoot`.
  function integrationDepsForBatch(batchId, _batch, env) {
    return {
      ...integrateModule.productionIntegrationDeps({ repoRoot: repoRoot() || ctmRoot, env }),
      db: db(),
      mutate: store,
    };
  }

  function verdictDepsForBatch(batchId, batch, env) {
    return verdictModule.productionVerdictDeps({
      repoRoot: repoRoot() || ctmRoot,
      store: { db: db(), mutate: store },
      router,
      env,
      // The re-gates (one eject-and-regate, then the bisect rounds) publish and delete through
      // the SAME git owner as the first integration — the rule, preserved here.
      integrationDeps: integrationDepsForBatch(batchId, batch, env),
    });
  }

  // One turn of the batch loop. A database with no core handle loops over nothing rather than throwing
  // (the same answer `closeDue` above gives); `readLandingJob` is the queue reader this module already
  // built for the watchdog's own (d) wait check, so the batch uses ONE reader of the landing queue.
  function runBatchLoop(nowMs) {
    const handle = db();
    if (!handle) return null;
    return programBatchLoop.runBatchLoopOnce(nowMs, {
      db: handle,
      mutate: store,
      repoRoot: repoRoot() || ctmRoot,
      integrationDeps: integrationDepsForBatch,
      verdictDeps: verdictDepsForBatch,
      readLandingJob,
      router,
    });
  }

  // The restart-survival reconciler, composed over the SAME surfaces
  // the programs API / EM door use (S.resumeLaneRuntime, S.wakeLifecycleSession, the DB-owner worker
  // stamp, the worker-notice queue). Absent surfaces degrade to "not wired" for that one half, never a
  // throw into the tick.
  const survivalStep = createSurvivalStep({ S, db, store, laneLiveness, getSession, peerDeps, router, sessionStatusFor });

  return { reconcile, readRunnerAlive, closeDue, runBatchLoop, survivalStep };
}

/**
 * The LAUNCH-FAILURE PASS: ONE `lane.stage` event per (lane, launch) telling the program's EM that a
 * lane it started (or relaunched) never came back.
 *
 * WHY IT EXISTS. A lane's launch failure (lib/program/lane-launch-failure.js) was only ever COMPUTED —
 * lib/program/board.js renders `blocked/launch_failed` from it and no producer writes the fact
 * anywhere an EM is woken by. A relaunch that silently fails therefore leaves the EM watching a lane
 * that will never report; this pass is the producer that closes that loop, reading the SAME verdict
 * over the SAME rows the board reads.
 *
 * ONCE PER LAUNCH, DURABLY. The receipt IS the event row the first push wrote (`program_events`, kind
 * `lane.stage`, `payload_json.reason = 'launch_failed'` with the same `ticket_id` and `launched_at`),
 * so a CTM restart — which forgets every in-memory memo — cannot send the same alert twice, while a
 * later launch (a new `launched_at`) always earns its own. A lane whose brief carries no `launched_at`
 * dedups on the null stamp, i.e. at most ONE alert for that lane ever.
 *
 * "NOTHING TO PUSH" is never an error: no handle, no active program, no EM session and no event door
 * each answer `{pushed: 0}`, and one unreadable program or lane is REPORTED without costing the rest.
 * @param {{db?:Function, store?:Function, router?:object|null, sessionStatusFor?:Function|null,
 *          now?:Function}} deps `db` is the program handle getter, `store` the ONE owner mutation
 * @returns {{run:(at:number)=>Promise<{pushed:number, pushed_tickets:string[]}>}}
 */
function createLaunchFailureStep({ db, store, router, sessionStatusFor, now } = {}) {
  const handleOf = typeof db === 'function' ? db : () => null;
  const nowMs = () => (typeof now === 'function' ? Number(now()) : Date.now());
  // The board's OWN brief reader, resolved lazily so this module never adds a load-order edge (the
  // board is a large leaf that lib/program/watchdog-wiring.js already loads).
  let readLaneBriefOf = null;
  function briefOf(brief) {
    if (readLaneBriefOf === null) {
      try { readLaneBriefOf = require('./board').readLaneBrief; } catch (error) {
        // REPORT: an unloadable board reader means no launch-failure alerting this process — never a
        // failed tick; the fallback below keeps the pass working over the two fields it needs.
        console.warn('[lane-launch] board brief reader unavailable:', (error && error.message) || error);
        readLaneBriefOf = false;
      }
    }
    if (typeof readLaneBriefOf === 'function') return readLaneBriefOf(brief);
    const record = brief && typeof brief === 'object' && !Array.isArray(brief) ? brief : null;
    if (!record) return { state: null, at: null, launched_at: null };
    return {
      state: record.state === undefined || record.state === null ? null : String(record.state),
      at: record.at === undefined || record.at === null ? null : String(record.at),
      launched_at: record.launched_at === undefined || record.launched_at === null ? null : String(record.launched_at),
    };
  }
  /** The status-ledger word for a lane session, through the caller's reader. A missing reader or a
   *  reader that refuses is `null` ("no verdict this tick"), never a guessed `exited`. */
  function sessionStatusOf(sessionId) {
    if (typeof sessionStatusFor !== 'function' || !sessionId) return null;
    try {
      const word = sessionStatusFor(sessionId);
      return word === undefined || word === null ? null : String(word);
    } catch (error) {
      // REPORT: a faulty verdict reader is "no verdict", the same disposition the stage table takes.
      console.warn('[lane-launch] session status read failed:', (error && error.message) || error);
      return null;
    }
  }
  /**
   * Has this (ticket, launch) already been pushed? `true` on any fault EXCEPT a missing table — a
   * failed read must not become a second alert every minute, and a schema with no `program_events`
   * has no earlier row to find.
   */
  function alreadyPushed(handle, ticketId, launchedAt) {
    if (!handle || typeof handle.prepare !== 'function') return false;
    const launched = launchedAt === undefined || launchedAt === null ? null : String(launchedAt);
    const base = "SELECT 1 FROM program_events WHERE kind = 'lane.stage'"
      + " AND json_valid(payload_json)"
      + " AND json_extract(payload_json, '$.reason') = 'launch_failed'"
      + " AND json_extract(payload_json, '$.ticket_id') = ?";
    try {
      const row = launched === null
        ? handle.prepare(`${base} AND json_extract(payload_json, '$.launched_at') IS NULL LIMIT 1`).get(String(ticketId))
        : handle.prepare(`${base} AND json_extract(payload_json, '$.launched_at') = ? LIMIT 1`).get(String(ticketId), launched);
      return Boolean(row);
    } catch (error) {
      const message = String((error && error.message) || error);
      if (/no such table/i.test(message)) return false; // nothing was ever recorded here
      // REPORT: fail CLOSED — a broken receipt read must not turn one launch into an alert per tick.
      console.warn('[lane-launch] launch-failure receipt read failed:', message);
      return true;
    }
  }
  /** Enqueue the one event. The router when wired (the production door), else the owner mutation. */
  async function push(program, lane, failure, brief, at) {
    const programId = String(program.id);
    const target = program.em_ctm_session_id === undefined || program.em_ctm_session_id === null
      ? '' : String(program.em_ctm_session_id);
    if (!target) return false; // no EM to wake
    const payload = {
      ticket_id: lane.ticketId,
      slug: lane.slug,
      stage: 'blocked',
      reason: 'launch_failed',
      block_code: failure.reason,
      detail: failure.detail,
      launched_at: brief.launched_at === undefined || brief.launched_at === null ? null : String(brief.launched_at),
    };
    if (router && typeof router.enqueue === 'function') {
      const id = await router.enqueue({ programId, target, kind: 'lane.stage', payload });
      return id !== null && id !== undefined;
    }
    if (typeof store === 'function') {
      await store('programEventEnqueue', {
        programId, targetCtmSessionId: target, kind: 'lane.stage',
        payloadJson: JSON.stringify(payload), nextRetryAtMs: at, createdAtMs: at,
      });
      return true;
    }
    return false;
  }
  /**
   * One pass: every OPEN lane of every ACTIVE program, through the launch-failure reader. Sequential
   * (a tick is a single thread) so the first push of a launch is always visible to the next lane's
   * receipt read.
   * @param {number} [at] epoch ms — the deadline clock, no clock read inside
   */
  async function run(at = nowMs()) {
    const handle = handleOf();
    if (!handle || typeof handle.prepare !== 'function') return { pushed: 0, pushed_tickets: [] };
    let programs = [];
    try {
      programs = handle.prepare("SELECT id, em_ctm_session_id FROM programs WHERE state = 'active'").all();
    } catch (error) {
      // REPORT: a schema with no programs table has no lane to alert about.
      console.warn('[lane-launch] active program read failed:', (error && error.message) || error);
      return { pushed: 0, pushed_tickets: [] };
    }
    const pushedTickets = [];
    for (const program of programs) {
      let lanes = [];
      try {
        lanes = listLanes(handle, String(program.id));
      } catch (error) {
        // REPORT: one unreadable program must not cost every other program its alert.
        console.warn('[lane-launch] lane read failed:', (error && error.message) || error);
        continue;
      }
      for (const lane of lanes) {
        if (!lane || lane.ended || !lane.ctmSessionId) continue;
        try {
          const brief = briefOf(lane.brief);
          if (alreadyPushed(handle, lane.ticketId, brief.launched_at)) continue;
          const failure = laneLaunchFailure({
            lane,
            reports: latestReports(handle, lane.ticketId, 5),
            sessionStatus: sessionStatusOf(lane.ctmSessionId),
            brief,
            nowMs: at,
          });
          if (!failure) continue;
          if (!(await push(program, lane, failure, brief, at))) continue;
          pushedTickets.push(String(lane.ticketId));
        } catch (error) {
          // REPORT: level-triggered — a refused push leaves the lane un-alerted and the next tick
          // re-derives the same fact.
          console.warn('[lane-launch] launch-failure push failed:', (error && error.message) || error);
        }
      }
    }
    return { pushed: pushedTickets.length, pushed_tickets: pushedTickets };
  }
  return { run };
}

/**
 * Build the ONE `{run(at)}` the watchdog tick calls. It runs the
 * lane-resume step, then the worker-restart-strand step. Every dep is read off `S`
 * at CALL time, so a surface published later in the boot (S.resumeLaneRuntime, S.wakeLifecycleSession)
 * is present by the first tick. `run.cappedLanes()` is the accessor the capped-lane ledger reads.
 *
 * It also runs the launch-failure pass: a lane whose (re)launch never took is a lane the program's EM
 * has to hear about once, which is what `createLaunchFailureStep` enqueues (see its own note).
 */
function createSurvivalStep({ S, db, store, laneLiveness, getSession, peerDeps, router, sessionStatusFor } = {}) {
  const bootRestoreSettled = () => {
    try { return require('../boot-restore-state').bootRestoreSettled() !== false; } catch { return true; }
  };
  // Boot instant from THIS process's own uptime — no ledger read on the tick path. The nudge text is
  // decorative; the STALL WINDOW is what matters and it starts here.
  const bootMs = Date.now() - Math.max(0, process.uptime() * 1000);
  const bootAt = new Date(bootMs).toISOString();
  const bootCause = () => (S && (S._bootStartedBecause || S.bootStartedBecause)) || null;
  const getBootCause = () => (typeof bootCause() === 'function' ? bootCause()() : bootCause());

  const submitPrompt = (payload) => {
    const api = S && S.remoteSessionsApi;
    if (!api || typeof api._sendRemoteTerminalSubmission !== 'function') return Promise.resolve(false);
    return api._sendRemoteTerminalSubmission({ ctmAuth: {} }, payload.sessionId, payload.text, { messageId: payload.clientMessageId, source: 'lane-survival', action: 'submit-prompt' });
  };

  const core = createLaneResumeCore({
    laneLiveness,
    wakeSession: (id, opts) => (S && typeof S.wakeLifecycleSession === 'function' ? S.wakeLifecycleSession(id, opts) : Promise.resolve(false)),
    resumeLaneRuntime: (args) => (S && typeof S.resumeLaneRuntime === 'function' ? S.resumeLaneRuntime(args) : Promise.resolve({ ok: false, code: 'resume_launch_failed', message: 'no lane runtime on this box' })),
    relaunchDeadLead: (id) => (S && typeof S.relaunchDeadLead === 'function' ? S.relaunchDeadLead(id) : Promise.resolve({ ok: false, code: 'resume_launch_failed', message: 'no dead-lead relauncher on this box' })),
    // A RELAUNCH is a launch: the row is re-stamped for it and the delivery watch re-armed over the
    // restarted process (lib/program/lane-close.js#armRelaunchedLaneBrief). The owner mutation is the
    // `store` this module already holds, and the watch is the boot's OWN cached bundle
    // (lib/program/lane-brief-ack.js#laneBriefDeliveryFor caches on `S`, so the deps the boot wired are
    // the ones read here) — absent, the relaunch still happens and the arm reports the gap.
    mutate: store,
    watchBriefDelivery: (args) => {
      const watch = laneBriefWatchOn(S);
      // Read at CALL time (the bundle is published later in the boot than this factory runs), and a
      // refusal is THROWN so the arm reports `watch_error` instead of claiming a watch it never started.
      if (!watch) throw new Error('the lane brief delivery watch is not wired on this box');
      return watch(args);
    },
    // The stranded-lead relaunch restarts the session in place, so its relaunch prompt cannot ride the
    // argv (the restore replays the provider's own resume spec) — the arm types it through the SAME
    // idle-only submission door the worker-strand nudge below uses.
    submitPrompt,
    now: () => Date.now(),
  });

  // The lanes whose automatic resume the core REFUSED — second failure
  // mode beside cap (`laneStep.cappedLanes()`). Cleared per lane the moment a later resume
  // succeeds, so the ledger's `lane_gone` never names a lane CTM did bring back.
  const resumeFailures = new Set();
  function recordResumeOutcome(lane, result) {
    const ticketId = lane && lane.ticketId !== undefined && lane.ticketId !== null ? String(lane.ticketId) : '';
    if (!ticketId) return;
    if (result && result.ok) resumeFailures.delete(ticketId); else resumeFailures.add(ticketId);
  }

  const laneStep = createLaneResumeStep({
    listLiveLanes: () => {
      const handle = db();
      if (!handle) return [];
      try {
        return handle.prepare('SELECT * FROM program_lanes WHERE ended_json IS NULL').all().map(toLaneRow);
      } catch (error) {
        /* REPORT: a schema without program_lanes has no lanes to resume. */
        console.warn('[lane-resume] lane list failed:', (error && error.message) || error);
        return [];
      }
    },
    livenessFor: laneLiveness,
    resumeLane: (lane, options) => core.resumeLaneCore(lane, options).then(
      // Record OTHER failure mode — a resume the core refused — beside the
      // cap the step already exposes through `cappedLanes()`, so the ledger's `lane_gone` fires for
      // "resume failed" as well as "capped". A success clears the lane. Wrapping is the one way to read
      // this without editing lib/program/watchdog-lane-resume.js.
      (result) => { recordResumeOutcome(lane, result); return result; },
      (error) => { recordResumeOutcome(lane, null); throw error; },
    ),
    store: { latestReports: (ticketId, n) => latestReports(db(), ticketId, n) },
    bootRestoreSettled,
    bootCause: getBootCause(),
    bootAt,
    canonicalMachineId: () => canonicalMachineId(peerMachineIdOf(S)),
    submitPrompt,
    // The BOX's own second source — the launched claims this machine holds, shaped as lane
    // stubs so the SAME resume core and cap apply (see lib/program/watchdog-lane-resume.js). A
    // schema without the claims table (or its v103 `origin` column) simply has none.
    listRemoteClaims: () => listRemoteClaims(db),
    // The HOME's liveness ask — one `program.lane_control` (action liveness) per launched
    // remote lane per tick, at most once a minute per lane (lane-remote-lifecycle.js owns the rate
    // limit and the row write). `remoteCtx` is the ctx that ask needs.
    remoteLivenessTick: (lanes, ctx) => remoteLaneLivenessTick(lanes, ctx),
    remoteCtx: {
      // Read at TICK time so a program handle published later in the boot is seen; `readLaneState`
      // calls `db.prepare`, so the getter must resolve to the handle, never to the getter itself.
      get db() { return db(); },
      mutate: store,
      now: () => Date.now(),
      // The ONE transport seam, from the peer bundle the reconciler and the adopt path already use —
      // never a require of peer-transport / hub-bridge-box here (tools/test-reach-lint.js).
      deps: {
        sendToMachine: peerDeps && typeof peerDeps.sendToMachine === 'function' ? peerDeps.sendToMachine : undefined,
        selfInstanceId: peerDeps && typeof peerDeps.selfInstanceId === 'function' ? peerDeps.selfInstanceId : undefined,
      },
    },
  });

  const workerStep = createWorkerRestartStrandStep({
    listStrandedWorkers: () => {
      const handle = db();
      if (!handle) return [];
      try {
        // terminal_at is TEXT NOT NULL DEFAULT '' (05-migrate-to.js), so this selects the same rows, and the plain equality lets worker_sessions_terminal_created SEARCH instead of SCAN.
        return handle.prepare("SELECT ctm_session_id, parent_ctm_session_id, runtime_json, launch_json, generation, created_at FROM worker_sessions WHERE terminal_at = '' AND created_at < ?")
          .all(new Date(bootMs).toISOString())
          .map((row) => ({
            ctmSessionId: String(row.ctm_session_id),
            parentCtmSessionId: String(row.parent_ctm_session_id || ''),
            generation: Number(row.generation || 1),
            title: workerTitleOf(S, row),
            runtimeJson: row.runtime_json,
          }));
      } catch (error) {
        /* REPORT: a schema without worker_sessions has no stranded workers. */
        console.warn('[worker-strand] worker list failed:', (error && error.message) || error);
        return [];
      }
    },
    workerLiveness: (id) => workerLivenessOf(getSession, id),
    stampTerminal: (worker, failure) => {
      const mod = require('../session-create/delegate-worker');
      if (!mod || typeof mod.markWorkerTerminal !== 'function') return null;
      return mod.markWorkerTerminal(worker.ctmSessionId, { terminalStatus: 'failed', failure });
    },
    nudgeWorker: (worker, text) => submitPrompt({ sessionId: worker.ctmSessionId, text, clientMessageId: `worker-strand-${worker.ctmSessionId}-${Date.now()}` }),
    noticeLead: (worker, text) => {
      const notices = require('../session-create/worker-notices');
      if (!notices || typeof notices.enqueueAttention !== 'function') return null;
      return notices.enqueueAttention({
        parent: worker.parentCtmSessionId, worker_id: worker.ctmSessionId, generation: worker.generation,
        kind: 'restart_strand', text, at_ms: Date.now(),
      });
    },
    lastProgressMs: (worker) => workerProgressMs(S, worker),
    bootRestoreSettled,
    bootMs,
    bootAt,
    bootCause: getBootCause(),
    // CTM_WORKER_RESTART_STALL_MS, default 600 000 ms — the e2e shortens it so the lead
    // wake lands inside its budget; unset is the source constant the step already defaults to.
    stallMs: envFlags.workerRestartStallMs(),
  });

  // The launch-failure pass — see `createLaunchFailureStep` above for its contract. It reads the tick's
  // own handle and the caller's status reader, and writes ONE event per (lane, launch) through the same
  // router every other program event takes.
  const launchFailureStep = createLaunchFailureStep({ db, store, router, sessionStatusFor });

  async function run(at = Date.now()) {
    const laneResume = await laneStep.run(at);
    const workerStrand = await workerStep.run(at);
    // The launch-failure pass LAST: the two reconcilers above may have just relaunched a lane, and this
    // reads the verdict over the rows they wrote, so a relaunch that failed to start is alerted in the
    // same tick rather than the next one.
    const launchFailed = await launchFailureStep.run(at);
    return { laneResume, workerStrand, launchFailed };
  }
  run.cappedLanes = () => laneStep.cappedLanes();
  // Other failure mode — a lane whose automatic resume the core refused.
  run.resumeFailedLanes = () => [...resumeFailures];
  // The boot pass (lib/program/watchdog-wiring-steps.js) reads these two
  // off the same step rather than re-deriving them — `machineId()` is this box's canonical id ("is this
  // lane local?") and `bootCause()` is the boot row's `startedBecause`, carried on the
  // one-shot `machine_restarted` row.
  run.machineId = () => canonicalMachineId(peerMachineIdOf(S));
  run.bootCause = () => getBootCause();
  return run;
}

/**
 * The BOX's own launched claims, as the watchdog step's second lane source. One row per
 * session THIS machine runs for a program whose EM lives elsewhere (v66 states the table, v103 adds
 * `origin`), shaped as lane stubs so `createLaneResumeStep` needs no second filter — `machineId:''`
 * reads local, exactly as the box-local primitives in lib/program/peer-handlers-lane-control.js say
 * "the session is HERE".
 *
 * `[]` for every "cannot be asked" case: no handle, or a schema older than v103's `origin` column (the
 * throw is REPORTED, never allowed to fail the tick).
 * @param {Function} db `() => handle|null` — the program (domain 'core') handle
 * @returns {Array<{ticketId:string, ctmSessionId:string, programId:string, machineId:string}>}
 */
function listRemoteClaims(db) {
  const handle = typeof db === 'function' ? db() : null;
  if (!handle || typeof handle.prepare !== 'function') return [];
  try {
    return handle.prepare(
      "SELECT ticket_id, ctm_session_id, program_id FROM program_member_claims"
      + " WHERE state = 'active' AND origin = 'launched'",
    ).all().map((row) => ({
      ticketId: String(row.ticket_id || ''),
      ctmSessionId: String(row.ctm_session_id || ''),
      programId: String(row.program_id || ''),
      machineId: '',
    }));
  } catch (error) {
    /* REPORT: a schema without program_member_claims (or its v103 `origin` column) has no launched
     * claims, so the tick has no box-side lanes to resume. */
    console.warn('[lane-resume] remote claim list failed:', (error && error.message) || error);
    return [];
  }
}

/**
 * The boot's lane-brief delivery watch, read off `S`. The factory caches its bundle on `S`
 * (lib/program/lane-brief-ack.js#laneBriefDeliveryFor), so this call returns the watch the boot wired —
 * with the store-status and diagnostic deps it was built with — and never a second, dep-less one.
 * `null` when the bundle is not up yet (a lane relaunched in that window keeps its relaunch and reports
 * the un-armed watch).
 * @param {object} S the server boot scope
 * @returns {Function|null} `watchBriefDelivery({sessionId, ticketId, firstLine, startedAt, ...})`
 */
function laneBriefWatchOn(S) {
  try {
    const bundle = require('./lane-brief-ack').laneBriefDeliveryFor(S, {});
    return bundle && typeof bundle.watchBriefDelivery === 'function' ? bundle.watchBriefDelivery : null;
  } catch (error) {
    /* REPORT: no watch bundle on this box — the relaunch still starts; only the arm is skipped. */
    console.warn('[lane-resume] lane brief watch unavailable:', (error && error.message) || error);
    return null;
  }
}

/** The peer/machine id this box publishes, for the "is this lane local?" compare. */
function peerMachineIdOf(S) {
  try {
    if (S && typeof S.getOwnMachineId === 'function') return S.getOwnMachineId();
    const identity = S && S._instanceIdentityAccess;
    if (identity && typeof identity.getCachedInstanceId === 'function') return identity.getCachedInstanceId();
  } catch (error) {
    /* REPORT: no identity reader → '' (an empty machine id reads local; see isLocalLane). */
    console.warn('[lane-resume] machine id read failed:', (error && error.message) || error);
  }
  return '';
}

/** A delegated worker's liveness: absent (no session), exited, or live. */
function workerLivenessOf(getSession, id) {
  const session = typeof getSession === 'function' ? getSession(id) : null;
  if (!session) return 'absent';
  if (session._exited || session._intentionalKill) return 'exited';
  return 'live';
}

/** A worker's title, for the notice text. */
function workerTitleOf(S, row) {
  try {
    const session = S && typeof S.getSession === 'function' ? S.getSession(String(row.ctm_session_id)) : null;
    if (session && session.title) return String(session.title);
    const recipe = row.launch_json ? JSON.parse(row.launch_json) : null;
    return String((recipe && (recipe.title || recipe.briefTitle)) || 'worker');
  } catch { return 'worker'; /* expected: a malformed launch_json falls back to a generic title */ }
}

/** The last provider-request / tool-call instant the worker's own runtime recorded (0 = none). */
function workerProgressMs(S, worker) {
  try {
    const runtime = worker.runtimeJson ? JSON.parse(worker.runtimeJson) : null;
    const progress = runtime && runtime.progress;
    const record = typeof S?.progressForGeneration === 'function'
      ? S.progressForGeneration(progress, worker.generation)
      : (Array.isArray(progress) ? progress.find((p) => Number(p && p.generation) === worker.generation) : progress);
    const current = record && record.current ? record.current : null;
    return current && Number.isFinite(Number(current.atMs)) ? Number(current.atMs) : 0;
  } catch { return 0; /* expected: a malformed runtime_json reads as "no progress evidence" */ }
}


// ── The progress-ledger per-lane FACT builders ──────────
// Moved VERBATIM out of lib/program/watchdog-wiring.js (which is at its 1,500-line cap) so that file
// can grow the wiring. They live HERE rather than in -steps.js because -steps.js is required by
// lib/program/watchdog.js, whose module.exports = {...} runs last — a require of ./watchdog from a
// module in that cycle would see a partial exports object. This module is required only by
// lib/program/watchdog-wiring.js, after ./watchdog has fully loaded, so programWatchdog is complete.
const programWatchdog = require('./watchdog');
const { unackedCorrections } = require('./lane-message-kind');
const { unverifiedReadyNow } = require('./lane-evidence');
const { collectLaneJobs, escalationTrigger } = require('./escalation');
const { emWaitAnsweredFact } = require('./em-wait-answered');
// The lane's EM-owed wait — the SAME fact the report producer and the Stop
// hook read (lib/program/em-owed-wait.js#emOwedWaitFact), so the ledger's `em_owed_wait` reason can
// never disagree with the push that woke the EM. Returns `{wait, addressed}` or null.
const { emOwedWaitFact } = require('./em-owed-wait');
const { dialogFactFor } = require('./lane-key');
const { LANE_REVIEW_CLASSES, REVIEW_VERDICTS } = require('./lane-review');
const { decideLaneSilence } = require('./lane-silence');
/**
 * ONE platform fact for the ledger, read from rows CTM already owns.
 *
 *   * `wait_resolved`: the lane is waiting on a LANDING JOB that has settled, past (b)'s own
 *     grace, and no report followed — the identical rule lib/program/watchdog.js#waitStep alerts on,
 *     minus the alert. `readLandingJob` is the
 *     queue reader this module already built for that step, so there is ONE reader of the landing queue.
 *
 * Returns null for every "cannot be asked" case (no wait, no reader, an unreadable/unknown job, still
 * inside the grace, a report after the settle) — the same "no evidence this tick" disposition every
 * other reader in this module has.
 * @param {{lane:object, reports:Array, at:number, readLandingJob:Function|null}} args
 * @returns {{job_id:string, at:string}|null}
 */
function waitResolvedFact({ lane, reports, at, readLandingJob }) {
  if (typeof readLandingJob !== 'function') return null;
  const jobId = programWatchdog.landingJobIdOf(lane, reports);
  if (!jobId) return null;
  let job = null;
  try {
    job = readLandingJob(jobId, lane);
  } catch {
    // expected: an unreadable queue root answers "no evidence this tick", never a failed tick
    return null;
  }
  if (!job || !programWatchdog.WAIT_RESOLVED_STATES.includes(String(job.state || ''))) return null;
  const settledAt = programWatchdog.jobSettledAtMs(job);
  if (settledAt === null) return null;
  if (at - settledAt < programWatchdog.WATCHDOG.waitResolvedGraceMs) return null; // still inside the grace
  const reportAt = Array.isArray(reports) && reports.length ? programWatchdog.toMs(reports[0].at) : null;
  if (reportAt !== null && reportAt >= settledAt) return null; // a report followed the settle
  return { job_id: jobId, at: new Date(settledAt).toISOString() };
}

/**
 * ONE open lane's durable FACTS, as
 * lib/program/progress-ledger.js#ledgerFor expects them. Every one is read from rows CTM already has;
 * nothing here writes, parks, ends or re-models anything ("The tick is information").
 *
 *   * `stage`             the tick's own `computeLaneStage` answer
 *   * `unacked_corrections` the fact, through the leaf that owns the rule
 *   * `unverified_ready` the flag, RE-READ here: stands only while nothing the lane named landed
 *   * `review_stuck` the follow-up: a dispatched review of a risky/design `ready` whose record
 *                         is still un-settled — `{at}` (the RECORD's own dispatch stamp), and the
 *                         LEDGER ages it (lib/program/progress-ledger.js#REVIEW_STUCK_MS)
 *   * `escalation`: `escalationTrigger` pure verdict — REPORTED, never applied by the
 * LEDGER
 *   * `silence`: the silence episode's decision, through the SAME pure function the
 *                         watchdog's own step uses and over the same four readers (see the caller)
 *   * `wait_resolved`, above
 *   * `em_wait_answered` `{answered:true, at}` when the question behind the lane's EM
 *                         wait is already settled (lib/program/em-wait-answered.js#emWaitAnsweredFact) —
 *                         the LEDGER skips `em_wait` when this stands, so an answered wait stops ageing
 *   * `em_owed`          `{wait:{kind,since,…}, addressed}` when the lane's
 *                         newest report waits on something only its EM can clear — an `external` check,
 *                         or a `worker` it does not own (lib/program/em-owed-wait.js#emOwedWaitFact).
 *                         The LEDGER ranks it `em_owed_wait` (and skips an `addressed` one)
 *   * `activity_ms` (a)'s activity stamp for the lane
 *   * `dialog` the lane's live
 *                         blocking dialog, from the liveness the caller read — the fact whose row the
 *                         EM answers on (and the id its key door fences on). The mapping lives in
 *                         lib/program/lane-key.js#dialogFactFor (this file is at its size ceiling)
 *   * `liveness`          the caller's own liveness verdict for the lane (the SAME one it gave
 *                         `computeLaneStage`), or null when no reader is wired
 *   * `catalog` the machine catalog (lib/remote-machine-catalog.js
 *                         via lib/program/board.js#boardCatalog) the lane's identity is judged
 *                         against, or null. Absent (the default) the `lane_machine_unknown` fact is
 *                         NEVER set — the caller's CTM_LEDGER_LANE_GONE gate passes null when off.
 *   * `lane_machine_unknown` (RETURNED) — with a catalog, the lane's RESOLVED machine id is neither
 *                         this box nor one the catalog knows (lib/program/lane-machine.js).
 */
function laneFactsFor({ lane, reports, stage, at, db, readLandingJob, silenceReaders, activityMsFor, readReview, liveness = null, bootSettled = false, resumeCapped = false, resumeFailed = false, catalog = null }) {
  const activityMs = laneActivityMsFor(lane, reports, activityMsFor);
  // `escalationTrigger` input only (N1): the flag asks the RECORD for the ONE job it picks, never this list.
  const landingJobs = collectLaneJobs(lane, reports, readLandingJob);
  const storedUnverified = Boolean(reports && reports.length && reports[0].unverifiedReady === true);
  // The silence decision now also carries the gone-lane verdict. When it fires,
  // the lane is NOT silent — it is gone — so the `silence` fact is suppressed and a `lane_gone` fact
  // stands in its place (lib/program/progress-ledger.js#ledgerRowFor ranks it first).
  const silence = silenceFactFor({ lane, reports, stage, at, db, silenceReaders, liveness, bootSettled, resumeCapped, resumeFailed });
  const laneGone = Boolean(silence && silence.lane_gone === true);
  return {
    stage,
    unacked_corrections: unackedCorrections({ db, lane, reports, nowMs: at }),
    activity_ms: activityMs,
    unverified_ready: unverifiedReadyNow(storedUnverified, lane, reports, readLandingJob),
    review_stuck: reviewStuckFact({ lane, reports, readReview }),
    escalation: escalationTrigger({ lane, reports, landingJobs, stallCount: lane.stallCount }),
    silence: laneGone ? null : silence,
    ...(laneGone ? { lane_gone: true } : {}),
    wait_resolved: waitResolvedFact({ lane, reports, at, readLandingJob }),
    em_wait_answered: emWaitAnsweredFact({ db, lane, reports }),
    // The lane's EM-owed wait, or null. `{wait:{kind,since,…}, addressed}` —
    // the ledger ranks `external`/`worker` waits (see LEDGER_REASONS `em_owed_wait`) and skips an
    // addressed one. Null on any read failure, exactly as if the lane had no such wait.
    em_owed: emOwedWaitFact({ db, lane, reports }),
    dialog: dialogFactFor({ liveness, activityMs }),
    // Present ONLY when a catalog can be asked AND it does not know the
    // lane's RESOLVED machine — an empty or known id carries no key at all, so the ledger reason
    // `lane_machine_unknown` (lib/program/progress-ledger.js#ledgerRowFor) can never fire without it.
    ...(catalog && laneMachineUnknown(lane, { catalog }) ? { lane_machine_unknown: true } : {}),
  };
}

/**
 * The follow-up: the `review_stuck` GATE — the three conditions that make a lane's
 * un-settled review the EM's business. The AGE is not one of them: this answers "a review of this lane's
 * `ready` was dispatched and never settled", the ledger ages it against REVIEW_STUCK_MS.
 *
 *   · the lane's class is risky|design — the same gate lib/program/lane-review.js#reviewDecision
 *     dispatches on, read from that module's own LANE_REVIEW_CLASSES so the two can never disagree;
 *   · the NEWEST report is `ready` (the review is dispatched per ready report, so a lane that moved on
 *     is a settled question);
 *   · `program_lanes.review_json` resolves to a record that is NOT terminal — read through the one
 *     reader (`createReadLaneReview`), so the flag and the record cannot disagree about "no verdict".
 *
 * The record's own `at` is the stamp the ledger ages: on dispatch it is the dispatch time, and
 * `settleReview` rewrites it WITH the verdict, so a record that settled into pass|concerns|fail is
 * terminal and never reaches here. A record that settled `unknown` is still un-settled in the only sense this rule can read, so it
 * ages from that settle stamp — which is the honest answer, since nothing ever will settle it again.
 * NEVER THROWS — an unreadable record is "no verdict yet", exactly as the reader itself decides.
 * @returns {{at:string|null}|null}
 */
function reviewStuckFact({ lane, reports, readReview }) {
  if (typeof readReview !== 'function') return null;
  if (!LANE_REVIEW_CLASSES.includes(String((lane && lane.laneClass) || ''))) return null;
  const newest = Array.isArray(reports) && reports.length ? reports[0] : null;
  if (!newest || String(newest.state || '') !== 'ready') return null;
  let review = null;
  try {
    review = readReview(lane, reports);
  } catch {
    // expected: a refused read is "no review to age" — REPORT: value, never a failed tick
    return null;
  }
  if (!review || REVIEW_VERDICTS.includes(String(review.verdict))) return null;
  return { at: review.at === null || review.at === undefined ? null : String(review.at) };
}

/**
 * (a)'s activity stamp for ONE lane, as the ledger's `progressing` reads it: (a)'s own reader
 * (the session-status ledger's stamps plus the raw PTY/input activity, lib/program/watchdog-wiring.js
 * #createLastActivityAt) — the SAME reading the stall counter measures — falling back to the lane's
 * newest report, so a lane on another machine (no local stamp) still ages. `null` when neither is
 * readable, which the ledger reads as "no evidence of movement".
 * @returns {number|null} epoch ms
 */
function laneActivityMsFor(lane, reports, activityMsFor) {
  if (typeof activityMsFor !== 'function' || !lane || !lane.ctmSessionId) return null;
  let stamp = null;
  try {
    stamp = programWatchdog.toMs(activityMsFor(String(lane.ctmSessionId)));
  } catch {
    // expected: no session / no readable stamp — the report's own `at` below still ages the lane
    stamp = null;
  }
  if (stamp !== null) return stamp;
  return programWatchdog.toMs(Array.isArray(reports) && reports.length ? reports[0].at : null);
}

/**
 * The lane-silence detector's answer for ONE lane, as the ledger's
 * `silent` fact. It is the SAME pure decision (lib/program/lane-silence.js#decideLaneSilence) the
 * watchdog's own silence step acts on, over the SAME four readers — so a lane can never be "silent" in
 * one surface and progressing in the other — and only the ESCALATE phase is reported here: a lane the
 * cheap nudge has not fixed is the fact the EM must see.
 *
 * The SAME decision also owns the gone-lane rule (`lane-silence.js`
 * #decideLaneSilence's `lane_gone` verdict), so this reader answers with a second shape —
 * `{lane_gone:true, sinceMs}` when the lane is local, absent after boot settle and its resume was
 * capped/failed. The caller maps that onto the ledger row's `lane_gone` fact, which ranks first.
 * @returns {{silent:true, sinceMs:number|null}|{lane_gone:true, sinceMs:number|null}|null}
 */
function silenceFactFor({ lane, reports, stage, at, db, silenceReaders, liveness = null, bootSettled = false, resumeCapped = false, resumeFailed = false }) {
  if (!lane || !lane.ctmSessionId) return null;
  const readers = silenceReaders && typeof silenceReaders === 'object' ? silenceReaders : null;
  const hasActivityReader = !!readers && typeof readers.agentActivityMsFor === 'function';
  const sessionId = String(lane.ctmSessionId);
  const latestReport = reports && reports.length ? reports[0] : null;
  let sinceMs = null;
  if (hasActivityReader) {
    try {
      sinceMs = programWatchdog.toMs(readers.agentActivityMsFor(sessionId));
    } catch {
      // expected: a session mid-teardown has no verdict — the report stamp below still ages the lane
      sinceMs = null;
    }
  }
  if (sinceMs === null) sinceMs = programWatchdog.toMs(latestReport && latestReport.at);
  const safeIds = (fn) => {
    try {
      return fn();
    } catch {
      // expected: an unreadable runtime map answers "no worker evidence", never a failed tick
      return null;
    }
  };
  const decision = decideLaneSilence({
    lane,
    stage,
    latestReport,
    at,
    silenceSinceMs: sinceMs,
    inFlight: {
      waitingOn: lane.waitingOn || null,
      landingJob: programWatchdog.landingJobIdOf(lane, reports),
      liveWorkerIds: readers && typeof readers.liveWorkerIdsFor === 'function' ? safeIds(() => readers.liveWorkerIdsFor(sessionId)) : [],
      ledgerRunning: readers && typeof readers.ledgerRunningFor === 'function' ? safeIds(() => readers.ledgerRunningFor(sessionId)) === true : false,
    },
    lastNudgeAtMs: readers && typeof readers.lastLaneSilenceAtMs === 'function' ? readers.lastLaneSilenceAtMs(db, lane.ticketId, 'nudge') : null,
    lastEscalationAtMs: readers && typeof readers.lastLaneSilenceAtMs === 'function' ? readers.lastLaneSilenceAtMs(db, lane.ticketId, 'escalate') : null,
    // The three inputs the gone-lane rule needs — the SAME liveness verdict the
    // caller already read, whether the boot's restore has settled, and whether this lane's automatic
    // resume was capped or failed. The CALLER gates the flag; with them absent the rule is inert.
    liveness, bootSettled, resumeCapped, resumeFailed,
  });
  // A LOCAL, non-ended lane, absent after boot settle, whose resume was capped/failed is
  // GONE — a fact of its own, not silence. Surfaced as a `lane_gone` marker the caller maps onto the
  // ledger row's `lane_gone` fact (ranks it first). It is a PUSH, never a nudge.
  if (decision.reason === 'lane_gone') return { lane_gone: true, sinceMs };
  // The escalate report needs the readers; without them the earlier contract is "no silent fact".
  if (!hasActivityReader) return null;
  if (decision.action !== 'escalate') return null;
  return { silent: true, sinceMs };
}

module.exports = {
  createMachineFacts, createPlatformSteps,
  // The launch-failure pass (its own factory so a caller — or a unit — can drive it without a tick).
  createLaunchFailureStep,
  waitResolvedFact, laneFactsFor, reviewStuckFact, laneActivityMsFor, silenceFactFor,
};


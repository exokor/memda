'use strict';

// The memory
// maintenance jobs' registration, lifted out of agent.js::main (which is at its 1,115-own-line
// function-size ceiling in lint/file-size-baseline.json — the ceiling is not raised, so the block
// moves here and main calls this one function). Behaviour is unchanged: the SAME descriptors, in the
// SAME order relative to the jobs around them (conversation-subscriber before, `think` after), with the
// same arguments.
//
//   * `memory-consolidation` — moved verbatim.
//   * `note-maintenance` — the daily job: merge and dedupe every agent memory note; it never
//     writes a note's text and never deletes a row. Placement `home`, the same rule as the file notes
//     it maintains. `MEMDA_NOTE_MAINTENANCE=0` (lib/env-flags.js, default ON) makes the run a no-op.
//
// The `clampInterval` helper is the one every scheduler interval in main used; it is required here
// directly (lib/ is the layer memory/ may reach, dependency-lint's shared-memda ladder).

const { clampInterval } = require('../lib/agent-clamps');

/**
 * Register the memory maintenance jobs on the scheduler.
 *
 * @param {object} deps
 * @param {object} deps.scheduler the scheduler
 * @param {(name:string, fn:Function)=>Promise<*>} deps.runIfHome placement gate: run only on the home machine
 * @param {object} deps.config the runtime config (this function reads `config.intervals`)
 * @param {object} deps.telemetry the telemetry sink (track / trackError)
 * @param {object} deps.brain the brain handle each job's run() closes over
 * @param {Record<string, string|undefined>} [deps.env] the environment the `MEMDA_MEMORY_JUDGE`
 *   switch is read from. Defaulted to `process.env` so production is unchanged, but injectable so a
 *   test can prove "=0 registers no job / unset registers it" without mutating `process.env`.
 * @param {Function} [deps.createLocalReader] the memory judge's API-cooldown fallback reader
 *   FACTORY (`(opts) => {getInjectionTurn, close}`). Optional test/injection seam — forwarded to
 *   `registerMemoryJudge`, whose own default supplies the real one, so a caller that omits it is
 *   unchanged. Leave it `undefined` (not `null`) to let that default apply.
 */
function registerMemoryJobs({ scheduler, runIfHome, config, telemetry, brain, env = process.env, createLocalReader }) {
  scheduler.register({
    name: 'memory-consolidation',
    placement: 'home', // derives from replicated memda-coding rows — derivation home only
    networkClass: 'local', // Decisions are the deterministic defaultDecision (no model call); FTS search + loopback CTM reads only
    run: () => runIfHome('memory-consolidation', () => require('./consolidation').runMemoryConsolidation({ brain })),
    intervalMs: clampInterval(config.intervals?.memory_consolidation_ms, 60 * 60 * 1000),
    pool: 'maintenance',
    lane: 2,
    priority: 10,
    restartCatchupPolicy: 'defer',
    startDelayMs: 210000,
    workerFallbackLocal: false,
    onResult: (result) => {
      if (result?.skipped) {
        telemetry.track('memory_consolidation', { skipped: 1, reason: result.reason || 'unknown' });
      } else {
        const decisions = result?.decisions || {};
        if ((result?.processed || 0) > 0 || (result?.archivedStale || 0) > 0) {
          console.log(`[memda] Memory consolidation: ${result.processed || 0} processed, ${result.archivedStale || 0} stale archived`);
        }
        telemetry.track('memory_consolidation', {
          processed: result?.processed || 0,
          add: decisions.ADD || 0,
          update: decisions.UPDATE || 0,
          archive: (decisions.DELETE || 0) + (result?.archivedStale || 0),
          errors: result?.errors?.length || 0,
        });
      }
    },
    onError: (err) => {
      console.error('[memda] Memory consolidation error:', err.message);
      telemetry.trackError('memory_consolidation', err);
    },
  });

  // The daily agent-memory maintenance pass (dedupe/merge; it never writes a note's text
  // and never deletes a row). The pin fields — name, placement, intervalMs, startDelayMs — are
  // spelled LITERALLY at the registration site, the way `memory-consolidation` above is, so the
  // structural pins (tests-integration/job-placement.test.js, tests/agent-scheduler-stagger.test.js,
  // tests/scheduler-descriptor-contract.test.js) read them out of this file's source;
  // `noteMaintenanceJobDescriptor()` still supplies the body (`run`) and the pool/lane shape, and
  // tests-integration/note-dedupe-job.test.js asserts these literals equal the descriptor's fields.
  const noteMaintenance = require('./note-dedupe').noteMaintenanceJobDescriptor({ runIfHome, log: console });
  scheduler.register({
    ...noteMaintenance,
    name: 'note-maintenance',
    // The machine rule: a file note can be proved and recalled only on the machine whose
    // native ingest wrote it (memory/note-sets.js `originOf`; brain/knowledge-search.js:239-262
    // `_rowNativeEligible`, :291-305 `_nativeFilterSql`), so the maintenance pass runs on that home.
    placement: 'home',
    intervalMs: 24 * 60 * 60 * 1000, // daily — as brain-retention writes it; clampInterval() caps at 1 h (lib/agent-clamps.js MAX_INTERVAL_MS)
    // 4 min 30 s — the latest stagger value tests/agent-scheduler-stagger.test.js allows (see
    // memory/note-dedupe.js START_DELAY_MS); the descriptor carries the same value.
    startDelayMs: 270 * 1000,
    // Fail closed, like every other worker-backed job here (ingest, conversation-subscriber, think,
    // `jobs`, memory-consolidation above): lib/scheduler.js:142 `_canFallbackWorkerLocally` only
    // permits a local re-run for a constant-time control, and this job calls the model.
    workerFallbackLocal: false,
  });

  // The sampled offline memory judge. CTM records one row per memory injection and — on
  // this machine — the judge reads a 3% deterministic sample of the settled ones, asks the Memda
  // `background` role whether each shown note was relevant to the prompt and used by the reply, and
  // stores the verdicts in `memory_judgments` (migration 115) for the report's `effectiveness`
  // section. It runs every 4 h off the boot path: the model call is the expensive part, so the run
  // is day-capped (DAILY_CAP) and a cursor in `loop_checkpoints` makes a re-run idempotent.
  //
  // JOB-CATALOGUE NOTE: this registration makes `memory-judge` a member of the
  // production job set, so the catalogue tests that pin that set by source parsing
  // (tests/agent-scheduler-stagger.test.js EXPECTED_JOBS, tests-integration/job-placement.test.js's
  // home list) gain the name in the SAME commit. The job is worker-ROUTED (like `note-maintenance`
  // above): lib/scheduler-worker-jobs.js dispatches it to this module's runMemoryWorkerJob, whose
  // `memory-judge` case supplies the worker-side body.
  //
  // The pin fields (name, placement, intervalMs, startDelayMs, pool) are LITERALLY at that
  // registration site (the registerMemoryJudge helper just below), the way
  // `memory-consolidation`/`note-maintenance` above are, so the structural pins read them out of this
  // file's source.
  //
  // The call itself is spelled in the module-level `registerMemoryJudge` helper rather than inline
  // here for ONE structural reason: the descriptor pins parse the scheduler-registration call blocks
  // at a TWO-SPACE closing indent out of this file's SOURCE
  // (tests/scheduler-descriptor-contract.test.js, tests/agent-scheduler-stagger.test.js,
  // tests-integration/job-placement.test.js). Nested inside this `if` block the call would sit at
  // four spaces and be invisible to the regex parser, so a WORKER-ROUTED job would be missing from
  // the parsed descriptor set and the descriptor-contract equality ("every worker job is a registered
  // descriptor") would fail. The flag still gates registration: MEMDA_MEMORY_JUDGE=0 registers no job.
  if (env.MEMDA_MEMORY_JUDGE !== '0') {
    registerMemoryJudge({ scheduler, runIfHome, telemetry, brain, createLocalReader });
  }

  // The weekly
  // owner-voice pair build. It is WORKER-ROUTED like memory-judge just above: until this it ran inline
  // on the daemon main thread and could stall the event loop for minutes
  // (runtime=scheduler.job.writing-pairs-build, thread=main, worker_requested:false).
  //
  // The registration is a LITERAL block at the two-space indent the descriptor pins parse
  // (tests/scheduler-descriptor-contract.test.js — a descriptor CALL here would be invisible to
  // that parser, which is exactly why this job was missing from the pinned set), while the body stays
  // beside the build in memory/writing-pairs.js and is spread in, the way `note-maintenance` above
  // does it: the main-thread registration and the `writing-pairs-build` case of `runMemoryWorkerJob`
  // below (which lib/scheduler-worker-jobs.js dispatches to) cannot drift apart.
  //
  // The descriptor keeps its own flag-first check, so MEMDA_WRITING_PAIRS=0 still registers the job
  // and makes its run a `{ skipped: 'flag_off' }` no-op — the placement gate is only reached with the
  // flag on, so an off flag claims no home slot.
  //
  // The whole-message pass is INJECTED here, never required by memory/writing-pairs.js — a
  // require from there would close the import cycle the reach lint's `largestCycle` and
  // dependency-lint's cycle ceiling (0) refuse. BOTH sites — this registration and the worker entry
  // below — must wire it, or the weekly run reports `message: { skipped: 'not_wired' }`.
  const writingPairs = require('./writing-pairs').writingPairsJobDescriptor({
    runIfHome,
    log: console,
    deps: { runMessageLayer: require('./writing-message-job').runMessageLayerPass },
  });
  scheduler.register({
    ...writingPairs,
    name: 'writing-pairs-build',
    placement: 'home', // it writes shared `memda-writing` rows from every node's rows otherwise
    intervalMs: 7 * 24 * 60 * 60 * 1000, // weekly — as memory/writing-pairs.js's own descriptor has it
    startDelayMs: 900000, // 15 min — off the boot/readiness path and unique in the llm_background pool
    // Fail closed, like every other worker-backed job here (memory-consolidation/note-maintenance/
    // memory-judge above): lib/scheduler.js:142 `_canFallbackWorkerLocally` only permits a local
    // re-run for a constant-time control, and this job calls the model.
    workerFallbackLocal: false,
  });

  // The daily `claim-loop` — one job that re-proves every registered claim domain against new
  // episodes, gates new proposals and records what it did. Registered through its DESCRIPTOR, the way
  // `writing-rules` is (memory/writing-pairs.js:1189): the structural pins read literal registration
  // blocks out of this file's source, so they cannot see this one — and this job's 45-minute start
  // delay is deliberately outside the 5-minute boot-stagger rule those pins enforce. The placement
  // pin for it lives in tests-integration/job-placement.test.js.
  // MEMDA_CLAIM_LOOP=0 registers no job; read through the injected `env`, never process.env.
  if (env.MEMDA_CLAIM_LOOP !== '0') {
    scheduler.register(require('./claim-loop').claimLoopJobDescriptor({ runIfHome, log: console }));
  }

  // The
  // `running-facts` lifecycle — every 10 minutes it re-reads an adapter past each fact's `review_at`
  // and extends the window when the observation agrees, or expires the fact. Registered through
  // its DESCRIPTOR, exactly like the claim-loop above and for the same structural reason (the pins
  // brace-match the literal object-literal registrations at a two-space indent out of this file's
  // source, so a descriptor call like this one is invisible to them; its placement text lives in the
  // descriptor). Same `runIfHome` gating: facts are shared state, so one node reviews them for the
  // fleet. MEMDA_RUNNING_FACTS=0 registers no job; read through the injected `env`, never
  // process.env.
  //
  // The v1 subject registrations enter the process HERE, once, beside the registration — the core
  // module is the bottom of the ladder and must not carry an edge back to memory/ (a require cycle
  // dependency-lint would refuse). Registration is idempotent, and it touches only in-process maps.
  if (env.MEMDA_RUNNING_FACTS !== '0') {
    require('./fact-subjects').registerFactSubjects();
    // The live-observation adapters enter the process HERE too, beside the subjects — the
    // lifecycle job is the process that runs the contradiction rule, and it needs them. Both
    // registrations are idempotent, so a process that also serves `memda_fact` (memory/fact-tool.js)
    // registers them exactly once.
    require('./fact-adapters').registerFactAdapters();
    scheduler.register(require('../brain/running-facts').factLifecycleJobDescriptor({ runIfHome, log: console }));
  }
}

/**
 * Register the sampled offline memory judge.
 *
 * Split out of registerMemoryJobs for the structural reason in the comment at its call site: its
 * scheduler-registration call must sit at the two-space indent the descriptor pins parse. The
 * descriptor is otherwise exactly the one the pins name — literal `name`, `placement`, `intervalMs`,
 * `startDelayMs`, `pool`, `lane`, `priority`, `workerFallbackLocal: false`.
 *
 * @param {Function} [createLocalReader] the API-cooldown fallback reader factory, forwarded
 *   verbatim into `runMemoryJudge`. Defaults to the real reader (`require`d lazily inside the arrow,
 *   so an all-API run never loads the CTM reader closure); a test may inject its own.
 */
function registerMemoryJudge({ scheduler, runIfHome, telemetry, brain, createLocalReader = (opts) => require('./local-turn-reader').createLocalTurnReader(opts) }) {
  // The run-budget constants live with the run itself (memory/memory-judge.js) so the
  // descriptor's worker timeout and the run's own budget cannot drift apart — required LAZILY here,
  // the same shape as every other job module in this file.
  const { MEMORY_JUDGE_WORKER_TIMEOUT_MS, memoryJudgeBudgetMs } = require('./memory-judge');
  scheduler.register({
    name: 'memory-judge',
    // Local-brain note reads + the loopback CTM injection/turn reads + one `background`-role model
    // call, so this is the `llm` network class (the same class note-dedupe.js's model job declares).
    networkClass: 'llm',
    // Derivation home only: the note bodies come from THIS machine's local brain by id, and the
    // injection rows come from THIS machine's CTM. Two machines judging the same receipt would
    // double-write the verdict ledger's primary key, so the run is home-placed.
    placement: 'home',
    intervalMs: 6 * 60 * 60 * 1000, // every 6 h — the 3% sample needs no tighter cadence than this
    // 4 min 45 s — inside the 5-minute boot-stagger rule, and unique in the `maintenance` pool
    // (memory-consolidation is at 3 min 30 s). See tests/agent-scheduler-stagger.test.js.
    startDelayMs: 285 * 1000,
    pool: 'maintenance',
    lane: 2,
    priority: 10,
    restartCatchupPolicy: 'defer',
    workerFallbackLocal: false,
    // An EXPLICIT worker timeout (was absent, so lib/scheduler.js:1701 handed the job the 120 s
    // default from agent.js:1151-1154 and a run that judged every eligible injection — one serial model
    // call apiece — was killed mid-walk, losing every verdict and saving no checkpoint).
    // lib/scheduler.js:1701 passes it as the worker request boundary and the runtime pool honours it.
    workerTimeoutMs: MEMORY_JUDGE_WORKER_TIMEOUT_MS,
    // Production runs the WORKER body (lib/scheduler.js::_runJob sends a worker job to the pool
    // and bypasses `run`), which can otherwise not see the timeout it was given — lib/scheduler.js:1700
    // reads `workerTimeoutMs` into the pool request OPTIONS, not into the payload. Carrying it here (the
    // documented `workerPayload` hook, exactly as note-maintenance does) lets the worker body derive the
    // SAME budget through `memoryJudgeBudgetMs`, so the two run paths cannot drift apart.
    workerPayload: { workerTimeoutMs: MEMORY_JUDGE_WORKER_TIMEOUT_MS },
    run: () => runIfHome('memory-judge', () => require('./memory-judge').runMemoryJudge({
      brain, budgetMs: memoryJudgeBudgetMs(MEMORY_JUDGE_WORKER_TIMEOUT_MS),
      // The API-cooldown fallback reader factory — the caller's, or `registerMemoryJudge`'s own
      // default (the real reader, `require`d lazily inside the arrow). The judge builds the reader only
      // on a fallback, so an all-API run never loads the reader's CTM closure.
      createLocalReader,
    })),
    onResult: (result) => {
      if (!result) return;
      const skipped = result.skipped || {};
      console.log(`[memda] Memory judge: judged ${result.judged || 0} of ${result.eligible || 0} eligible (scanned ${result.scanned || 0})`);
      telemetry.track('memory_judge', {
        scanned: result.scanned || 0,
        eligible: result.eligible || 0,
        judged: result.judged || 0,
        notes_unavailable: skipped.notes_unavailable || 0,
        turn_unavailable: skipped.turn_unavailable || 0,
        parse_error: skipped.parse_error || 0,
        // WHY answers failed to parse — one count per reason class (id suffixes stripped),
        // plus provider_error for a seam throw. The samples stay in the checkpoint row, never here.
        parse_reasons: skipped.parse_reasons || {},
        // WHY a turn could not be read — one count per error class (mirrors parse_reasons).
        // The samples stay in the checkpoint row, never here.
        turn_reasons: skipped.turn_reasons || {},
        cap: skipped.cap || 0,
        // A run that stopped on its own time budget (the scheduler/pool would otherwise kill it).
        budget: skipped.budget || 0,
      });
    },
    onError: (err) => {
      console.error('[memda] Memory judge error:', err.message);
      telemetry.trackError('memory_judge', err);
    },
  });
}

// ── the worker-side bodies ──────────────────────────────────────────────────────────────────────
// A worker-routed job is run by lib/scheduler-worker-jobs.js in the worker process, which holds a
// READ-ONLY brain handle. `dependency-lint`'s shared-memda ladder forbids `packages/agent/lib` from requiring
// `memda` at all, and its ledger is at its exact ceiling and only shrinks
// (lint/dependency-baseline.json), so the two bodies live HERE — beside their registration, in the
// layer that may reach them — and lib/ calls this one function. It is the same split the sibling
// cases use: reads through this process's handle, writes crossing to the brain owner through
// `loops/brain-write.js` (handed in by the caller as `brainWrite`).
//
// EVERY require of a job module is LAZY, inside the branch that needs it: the worker process must not
// pull the consolidation engine, the note engine (which requires `brain.js` at its own top level) or
// anything they pull in just to be able to run one job. The one top-level require above
// (`../lib/agent-clamps`) is the module's only eager edge, and it stays a memory→lib edge (allowed).

/** The jobs this module serves a worker-side body for; the registration above must match it exactly. */
const MEMORY_WORKER_JOBS = Object.freeze(['memory-consolidation', 'note-maintenance', 'memory-judge', 'writing-pairs-build']);

/**
 * Run one of the memory jobs in the worker process.
 *
 * @param {string} name a member of MEMORY_WORKER_JOBS
 * @param {{brain:object, brainWrite?:Function, workerTimeoutMs?:number, runIfHome?:Function, createLocalReader?:Function}} deps
 *   `brain` is the worker's read-only handle; `brainWrite` is the owner write seam
 *   (loops/brain-write.js's `brainWrite`), defaulted lazily so a caller that omits it still writes
 *   through the owner rather than into the read-only handle; `workerTimeoutMs` is the descriptor's own
 *   worker timeout, carried in the worker payload (lib/scheduler-worker-jobs.js) so the run budget
 *   derives from the SAME number as the scheduler's kill boundary; `runIfHome` is
 *   the placement gate, INJECTED by the caller (lib/scheduler-worker-jobs.js) and only forwarded to
 *   the one case that needs it (`writing-pairs-build`) — this module never requires
 *   lib/derivation-home.js, so the import cycle lint/test-reach-baseline.json pins cannot grow.
 *   `createLocalReader` is the API-cooldown fallback reader factory, forwarded only to the
 *   `memory-judge` case; it defaults to the real reader (`require`d lazily inside the arrow) and a
 *   test may inject its own.
 * @returns {Promise<object>} the job's own run record
 */
async function runMemoryWorkerJob(name, { brain, brainWrite = null, workerTimeoutMs = null, runIfHome = null, createLocalReader = (opts) => require('./local-turn-reader').createLocalTurnReader(opts) } = {}) {
  switch (name) {
    case 'memory-consolidation':
      // Derived from replicated rows — the derivation home only (runIfHome is the
      // caller's; this function is the body the worker case wraps).
      return require('./consolidation').runMemoryConsolidation({ brain });
    case 'note-maintenance': {
      const write = typeof brainWrite === 'function' ? brainWrite : require('../loops/brain-write').brainWrite;
      const noteDedupe = require('./note-dedupe');
      // The kv store is the split every worker job uses — reads from this process's
      // read-only handle, writes crossing to the brain owner. The model seam is deliberately NOT passed:
      // memory/note-dedupe.js resolves its own default (llm/model-roles.completeForRole) when the caller
      // passes neither `complete` nor `deps.complete`. The budget comes from the descriptor's timeout
      // through the ONE derivation; an absent payload value falls back to the same constant.
      const record = await noteDedupe.runNoteMaintenance({
        db: brain.getDb(),
        kvStore: { getKv: (key) => brain.getKv(key), setKv: (key, value) => write('setKv', key, value) },
        log: console,
        deps: { budgetMs: noteDedupe.noteMaintenanceBudgetMs(workerTimeoutMs) },
      });
      // Production takes THIS path (lib/scheduler.js::_runJob sends a worker job to the pool and
      // bypasses the descriptor's own `run`), so the "come back while a backlog remains" signal must
      // be attached here too — memory/note-dedupe.js#noteMaintenanceContinue is the ONE definition.
      return noteDedupe.noteMaintenanceContinue(record);
    }
    case 'memory-judge': {
      // The sampled offline judge. The worker's brain handle
      // is READ-ONLY, so the verdict batch + 365-day prune cross to the owner through `brainWrite`
      // (loops/brain-write.js → recordMemoryJudgments). memory/memory-judge.js resolves its OWN
      // default CTM read (memory/ctm-context-client → loopback CTM) and model seam
      // (llm/model-roles.completeForRole), both of which this worker process can reach — the same
      // loopback-CTM read memory-consolidation does and the same model seam note-dedupe does.
      //
      // The run budget derives from the descriptor's worker timeout, carried in the worker
      // payload (lib/scheduler-worker-jobs.js) — the SAME number the scheduler kills this job at, so a
      // run always checkpoints before that boundary. A missing/invalid payload value falls back to the
      // constant inside `memoryJudgeBudgetMs`.
      const write = typeof brainWrite === 'function' ? brainWrite : require('../loops/brain-write').brainWrite;
      const judge = require('./memory-judge');
      return judge.runMemoryJudge({
        brain,
        budgetMs: judge.memoryJudgeBudgetMs(workerTimeoutMs),
        write: (payload) => write('recordMemoryJudgments', payload),
        // The same fallback factory as the in-process registration above — the caller's, or this
        // parameter's own default (the real reader, `require`d lazily inside the arrow).
        createLocalReader,
      });
    }
    case 'writing-pairs-build':
      // The weekly owner-voice pair build. Its body lives beside the build
      // (memory/writing-pairs.js `runWritingPairsWorkerJob`) and resolves its OWN flag-first check and
      // placement gate, exactly as the descriptor's own `run` does. The worker's brain handle is
      // READ-ONLY, so every pair row crosses to the brain owner through `brainWrite`
      // (memory/voice-rows.js `writeMemoryRow`, and this job's own kv shim) and the `background`-role
      // model call is `llm/model-roles.completeForRole`, which this worker process resolves itself —
      // the same split the memory-judge case above uses. `runIfHome` is FORWARDED, never required here:
      // the caller (lib/scheduler-worker-jobs.js) already holds derivation-home.js, and a require on
      // this path would grow the import cycle past lint/test-reach-baseline.json's `largestCycle`.
      // The whole-message pass is injected HERE too (the worker path is production), so the
      // worker run cannot drift from the registration above — both wire the same module export.
      return require('./writing-pairs').runWritingPairsWorkerJob({
        runIfHome,
        log: console,
        deps: { runMessageLayer: require('./writing-message-job').runMessageLayerPass },
      });
    default: {
      // Typed, so lib/scheduler-worker-jobs.js throws the same MEMDA_UNSUPPORTED_WORKER_JOB family
      // the scheduler already knows rather than a bare Error.
      const err = new Error(`Unsupported memory worker job: ${name}`);
      err.code = 'MEMDA_UNSUPPORTED_MEMORY_WORKER_JOB';
      throw err;
    }
  }
}

module.exports = { registerMemoryJobs, MEMORY_WORKER_JOBS, runMemoryWorkerJob };

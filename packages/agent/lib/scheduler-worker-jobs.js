'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const { probeConnections, defaultInspectGithub } = require('../connections/probe');

const MEMDA_DIR = path.resolve(__dirname, '..');
const CONFIG_PATH = path.join(MEMDA_DIR, 'memda-config.json');

let _brain = null;

function _readConfig() {
  if (!fs.existsSync(CONFIG_PATH)) return {};
  try { return JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8')); }
  catch { return {}; }
}

// Lazy: loops/brain-write requires brain.js, which must not load at module scope here.
function _brainWrite(method, ...args) { return require('../loops/brain-write').brainWrite(method, ...args); }
// The memory jobs' worker-side bodies live with their registration (memory/memory-jobs.js); lazy, so
// the worker loads a job's engine only when it runs that job. The `writing-pairs-build` job rides this
// SAME seam (memory/memory-jobs.js's `runMemoryWorkerJob` case delegates to
// memory/writing-pairs.js), so this module gains no new edge on `memda` — dependency-lint's
// shared-memda ladder forbids `lib/` → `memda` and its ledger only shrinks.
function _runMemoryWorkerJob(name, deps) { return require('../memory/memory-jobs').runMemoryWorkerJob(name, deps); }

/**
 * Review fix: the CTM half of the daily delegate-facts refresh, run in THIS process.
 * The scheduler worker holds the CTM credential (`CTM_TOKEN`/`MEMDA_CTM_TOKEN`) and the brain owner
 * does not, and the owner's work queue executes ONE op at a time — so the fetches must not run
 * there. The tick already read the candidates (`delegate_candidates` on its result); this fetches
 * them here and sends the answers back to the owner as ONE write.
 * @param {{closed?:string[], open?:Array<{worker_id:string}>}} candidates the tick's own read
 * @returns {Promise<{scanned:number, fetched:number, changed:number, closed:number, failed:number, labels:object}>}
 */
async function runHelperRulesDelegateFactsRefresh(candidates) {
  const { ctmFactsFetcher, runDelegateFactsRefresh } = require('./helper-rules/delegate-facts-refresh');
  return runDelegateFactsRefresh({
    candidates,
    fetchFacts: ctmFactsFetcher(),
    applyPatches: (patches) => _brainWrite('helperRulesDailyTick', { phase: 'apply', patches }),
  });
}

function _ensureBrain() {
  if (_brain) return _brain;
  const brain = require('../brain');
  brain.ensureDb();
  _brain = brain;
  return _brain;
}

function _buildPollAdapters() {
  const config = _readConfig();
  const adapterRegistry = require('../adapters/registry');
  adapterRegistry.ensureBootstrapped();
  const adapters = [];
  // Same buildHealthReporter helper agent.js uses.
  const { buildHealthReporter } = require('../adapters/imessage');
  const brainWrite = _brainWrite;
  const brain = _ensureBrain();
  const imessageKvStore = { getKv: (key) => brain.getKv(key), setKv: (key, value) => brainWrite('setKv', key, value) };
  const adapterCtorOpts = {
    ctm: () => ({}),
    slack: () => ({
      ownerNames: [config.owner?.name, config.owner?.first_name].filter(Boolean),
    }),
    'imessage-history': () => ({ // id split -- see agent.js's copy of this comment
      services: config.adapters?.imessage?.services,
      onHealth: buildHealthReporter(imessageKvStore),
    }),
  };
  for (const entry of adapterRegistry.list({ mode: 'poll' })) {
    if (!adapterRegistry.isPollEnabledByConfig(entry.manifest, config)) continue;
    const optsFn = adapterRegistry.has(entry.id) && adapterCtorOpts[entry.id];
    const inst = adapterRegistry.instantiate(entry.id, optsFn ? optsFn() : {});
    if (inst) adapters.push(inst);
  }
  return adapters;
}

async function closePollAdapters(adapters) {
  const closeable = (Array.isArray(adapters) ? adapters : [])
    .filter((adapter) => adapter && typeof adapter.close === 'function');
  const settled = await Promise.allSettled(
    closeable.map((adapter) => Promise.resolve().then(() => adapter.close())),
  );
  const errors = settled
    .filter((result) => result.status === 'rejected')
    .map((result) => result.reason instanceof Error
      ? result.reason
      : new Error(String(result.reason)));
  if (!errors.length) return;
  const aggregate = new AggregateError(errors, `Failed to close ${errors.length} ingest adapter(s)`);
  aggregate.code = 'MEMDA_ADAPTER_CLOSE_FAILED';
  throw aggregate;
}

async function runIngestWithOwnedAdapters(adapters, ingestRunOnce) {
  let result;
  let ingestError = null;
  try {
    result = await ingestRunOnce(adapters);
  } catch (error) {
    ingestError = error;
  }

  let cleanupError = null;
  try {
    await closePollAdapters(adapters);
  } catch (error) {
    cleanupError = error;
  }

  if (ingestError) {
    if (cleanupError && ingestError && typeof ingestError === 'object' && Object.isExtensible(ingestError)) {
      ingestError.cleanupError = cleanupError;
    }
    throw ingestError;
  }
  if (cleanupError) throw cleanupError;
  return result;
}

function _phase(phases, name, startedAt, extra = {}) {
  phases.push({ name, duration_ms: Math.round(performance.now() - startedAt), ...extra });
}

async function _measurePhase(phases, name, fn) {
  const startedAt = performance.now();
  try {
    const result = await fn();
    _phase(phases, name, startedAt, { ok: true });
    return result;
  } catch (err) {
    _phase(phases, name, startedAt, { ok: false, error: String(err?.message || err).slice(0, 160) });
    throw err;
  }
}

async function runSchedulerJob(jobName, payload = {}) {
  const workerStartedAt = performance.now();
  const phases = [];
  const trigger = payload.trigger || 'interval';
  const modelOverride = payload.modelOverride || null;
  const brain = _ensureBrain();
  let result;
  const backpressure = _shouldSkipForProviderBackpressure(jobName, brain);
  const reflectFallbackOnly = jobName === 'reflect' && backpressure.skip;
  if (backpressure.skip && !reflectFallbackOnly) {
    result = backpressure;
    phases.push({
      name: 'provider.backpressure',
      duration_ms: 0,
      ok: true,
      skipped: true,
      provider: backpressure.provider,
      model: backpressure.model,
      error_type: backpressure.error_type,
    });
  } else {
    switch (jobName) {
      case 'ingest': {
        const adapters = await _measurePhase(phases, 'build_adapters', () => _buildPollAdapters());
        result = await _measurePhase(phases, 'ingest.runOnce', () => runIngestWithOwnedAdapters(
          adapters,
          (ownedAdapters) => require('../loops/ingest').runOnce(ownedAdapters),
        ));
        break;
      }
      case 'conversation-subscriber':
        result = await _measurePhase(phases, 'conversationSubscriber.runOnce', () => (
          require('../memory/conversation-subscriber').runConversationSubscriberOnce({ brain })
        ));
        break;
      case 'memory-consolidation':
        // Derived from replicated rows — the derivation home only. This worker path
        // is what production runs (agent.js's run wrapper is bypassed when the job is worker-routed).
        // The body lives with the job's registration in memory/memory-jobs.js (one lib → memory edge
        // for both memory jobs).
        result = await _measurePhase(phases, 'memoryConsolidation.run', () => require('./derivation-home').runIfHome(
          'memory-consolidation', () => _runMemoryWorkerJob('memory-consolidation', { brain }),
        ));
        break;
      case 'note-maintenance':
        // The daily agent-memory maintenance pass (merge/dedupe — it never rewrites a
        // note's text and never deletes a row). This worker holds the READ-ONLY brain handle: the
        // body reads through it and every write crosses to the brain owner through _brainWrite.
        // Derivation home only: one machine maintains, so two machines never decide differently.
        result = await _measurePhase(phases, 'noteMaintenance.run', () => require('./derivation-home').runIfHome(
          'note-maintenance',
          // `workerTimeoutMs` rides the descriptor's `workerPayload` (lib/scheduler.js:1699)
          // because the pool request OPTIONS (where lib/scheduler.js:1700 puts the timeout) never reach
          // this process. The body turns it into the run budget through note-dedupe's ONE derivation.
          () => _runMemoryWorkerJob('note-maintenance', {
            brain, brainWrite: _brainWrite, workerTimeoutMs: payload.workerTimeoutMs,
          }),
        ));
        break;
      case 'memory-judge':
        // The sampled offline judge. Same worker split as
        // note-maintenance just above — the READ-ONLY handle serves the local note reads, the
        // loopback CTM injection/turn reads and the one `background`-role model call, while every
        // verdict row crosses to the brain owner through _brainWrite. Derivation home only: the note
        // bodies and the CTM injections are THIS machine's, and two machines judging one receipt
        // would double-write the ledger's primary key.
        result = await _measurePhase(phases, 'memoryJudge.run', () => require('./derivation-home').runIfHome(
          'memory-judge',
          // `workerTimeoutMs` rides the descriptor's `workerPayload` (lib/scheduler.js:1695-1696)
          // because the pool request OPTIONS (where lib/scheduler.js:1701 puts the timeout) never reach
          // this process. The body turns it into the run budget through memory-judge's ONE derivation —
          // the same pattern as the note-maintenance case above.
          () => _runMemoryWorkerJob('memory-judge', {
            brain, brainWrite: _brainWrite, workerTimeoutMs: payload.workerTimeoutMs,
          }),
        ));
        break;
      case 'writing-pairs-build':
        result = await _measurePhase(phases, 'writingPairs.build', () => _runMemoryWorkerJob('writing-pairs-build', { brain, brainWrite: _brainWrite, runIfHome: require('./derivation-home').runIfHome }));
        break;
      case 'think':
        result = await _measurePhase(phases, 'think.runOnce', () => require('../loops/think').runOnce());
        break;
      case 'jobs': {
        // The one jobs engine, replacing
        // tasks.runDueTasks and skills.runDueSkills' interval path. The runner
        // runs inside this worker (read-only brain handle) and routes its own
        // writes through loops/brain-write — see jobs/job-runner.js.
        result = await _measurePhase(phases, 'jobs.runDueJobs', () => require('../jobs/job-runner').runDueJobs());
        const subPhases = Array.isArray(result?.decisions) ? result.decisions : [];
        for (const decision of subPhases.slice(0, 12)) {
          phases.push({
            name: `jobs.${String(decision.decision || 'decision').slice(0, 80)}`,
            duration_ms: 0,
            ok: !decision.error,
            nested: true,
            ...(decision.job_id ? { job_id: String(decision.job_id).slice(0, 80) } : {}),
            ...(decision.reason ? { reason: String(decision.reason).slice(0, 80) } : {}),
            ...(decision.error ? { error: String(decision.error).slice(0, 120) } : {}),
          });
        }
        break;
      }
      case 'reflect': {
        const { createDailySummaryGenerateFn } = require('../memory/daily-summary-generator');
        const generateFn = reflectFallbackOnly
          ? null
          : createDailySummaryGenerateFn({ model: modelOverride?.model || undefined });
        result = await _measurePhase(phases, 'reflect.runOnce', () => require('./derivation-home').runIfHome('reflect', () => require('../loops/reflect').runOnce({
          generateFn,
          allowProviderFallback: true,
          fallbackReason: reflectFallbackOnly ? 'provider_backpressure' : '',
          forceSummary: payload.forceSummary === true,
        }))); // derivation home only (see memory-consolidation above)
        break;
      }
      case 'backfill':
        result = await _measurePhase(phases, 'backfill.runOnce', () => require('../loops/backfill').runOnce({ phaseBudget: 1 }));
        if (result && result.done) result = { ...result, _done: true };
        break;
      case 'daily-backup':
        // Forward the runtime process's own AbortSignal so a job that
        // outlives its window (or the scheduler watchdog) aborts the file copy and the
        // child unwinds its temp file in-process instead of being SIGKILLed mid-copy.
        result = await _measurePhase(phases, 'brain.ensureDailyBackup', () => brain.ensureDailyBackup({ signal: require('./runtime-execution-context').current()?.signal || null }));
        break;
      case 'brain-retention':
        result = await _measurePhase(phases, 'brain.runBrainRetention', () => brain.brainRetentionJob(_brainWrite)); // brain owner holds the RW handle; this worker's is read-only — one short owner op per table
        break;
      case 'connections':
        // The connection probe runs here — this
        // worker is where the provider clients live (Slack auth.test, the Google
        // account files, the gateway /_status) — while every record write crosses
        // to the brain owner through _brainWrite, the same split brain-retention
        // uses above. The owner process stays credential-free.
        result = await _measurePhase(phases, 'connections.probe', () => probeConnections({
          read: (method, args) => brain[method](...(args || [])),
          write: (method, args) => _brainWrite(method, ...(args || [])),
          // Github is the metadata-only inspector (this machine's account snapshot). It
          // never runs `gh auth status`, a credential lookup, a login or an API call — that is
          // the human Connect/Reconnect path; a scheduled probe must not invent fresh
          // reachability. Injected EXPLICITLY here, and named through the probe module rather than
          // required from github/runtime.js directly: packages/agent/lib may not take a new module edge on
          // memda (tools/dependency-lint.js's shared-memda layer, whose baseline only shrinks).
          deps: { inspectGithub: defaultInspectGithub },
        }));
        break;
      case 'model-facts-sync':
        result = await _measurePhase(phases, 'modelFacts.sync', () => (
          require('../skills/_bundled/model-facts-sync/run').syncModelFacts()
        ));
        break;
      case 'telemetry:cleanup': {
        const { runTelemetryCleanup, isTelemetryCleanupLive } = require('../api-memda');
        const live = isTelemetryCleanupLive();
        result = await _measurePhase(phases, 'telemetry.runCleanup', () => runTelemetryCleanup({
          dryRun: !live,
          confirm: live ? 'delete' : '',
          source: 'scheduler',
        }));
        break;
      }
      case 'agent-benchmark': {
        const { runAgentBenchmarkSuite, resolveModelName } = require('../runtime/evaluation/agent-runner');
        const { runAgentLoop } = require('../coding-orchestrator');
        result = await _measurePhase(phases, 'agentBenchmark.runSuite', () => runAgentBenchmarkSuite({
          brain,
          runAgentLoop,
          model: resolveModelName(),
          timeoutMs: 120000,
        }));
        break;
      }
      case 'weekly-eval-loop': {
        const { run: runWeeklyEval } = require('../runtime/evaluation/weekly-eval-loop');
        const { runAgentLoop } = require('../coding-orchestrator');
        result = await _measurePhase(phases, 'weeklyEval.run', () => runWeeklyEval(brain, { runAgentLoop }));
        break;
      }
      case 'helper-rules-probe': {
        // This worker's brain handle is read-only, so the helper-rules record's
        // daily probe crosses to the owner through _brainWrite (the same split brain-retention uses).
        // The payload carries the refresh window (`sinceDays`/`limit`, the bounded-backfill entry
        // point); the owner returns the rows to visit rather than fetching them itself.
        const options = { sinceDays: payload.sinceDays, limit: payload.limit };
        const tick = await _measurePhase(phases, 'helperRules.dailyTick', () => _brainWrite('helperRulesDailyTick', options));
        // Review fix: the CTM fetch runs HERE, where the credential is.
        const refresh = await _measurePhase(
          phases,
          'helperRules.delegateFacts',
          () => runHelperRulesDelegateFactsRefresh(tick && tick.delegate_candidates),
        );
        result = { ...tick, delegate_refresh: refresh };
        break;
      }
      case 'deferred:embeddings-init':
        result = await _measurePhase(phases, 'embeddings.init', async () => ({
          ok: true,
          active: (await require('../embeddings').init()) === true,
        }));
        break;
      case 'deferred:temporal-backfill':
        // Sliced/async now — returns { processed, done }; the boot-side
        // deferred job (agent.js) re-arms while done===false.
        result = await _measurePhase(phases, 'brain.backfillTemporalValidity', async () => {
          const backfillResult = await _brainWrite('backfillTemporalValidity');
          return { rows: backfillResult.processed || 0, done: backfillResult.done };
        });
        break;
      case 'deferred:skill-reference-sync':
        result = await _measurePhase(phases, 'skillReference.sync', async () => {
          const { syncSkillReferences, checkImportedSkillUpdates } = require('../skills/claude-code-reader');
          const refResult = await syncSkillReferences();
          const updates = await checkImportedSkillUpdates();
          return { synced: refResult.synced || 0, updates: updates.length || 0 };
        });
        break;
      default: {
        const err = new Error(`Unsupported scheduler worker job: ${jobName}`);
        err.code = 'MEMDA_UNSUPPORTED_WORKER_JOB';
        throw err;
      }
    }
  }

  const phaseTotalMs = phases.reduce(
    (sum, phase) => sum + (phase.nested ? 0 : (Number(phase.duration_ms) || 0)),
    0
  );
  const runMs = Math.round(performance.now() - workerStartedAt);
  const envelope = {
    op: 'scheduler.runJob',
    job_name: String(jobName || '').slice(0, 120),
    pool: String(payload._workerPoolName || 'memda-runtime').slice(0, 80),
    slot: Number(payload._workerSlot) || 0,
    queue_ms: Math.max(0, Math.round(Number(payload._workerQueueMs) || 0)),
    run_ms: Math.max(0, runMs),
    phase_total_ms: Math.max(0, Math.round(phaseTotalMs)),
    unattributed_ms: Math.max(0, runMs - phaseTotalMs),
  };

  const projected = projectSchedulerResult(result);
  envelope.result_bytes = Buffer.byteLength(JSON.stringify(projected ?? null));
  if (projected && typeof projected === 'object' && !Array.isArray(projected)) {
    return { ...projected, _worker_phases: phases, _worker_envelope: envelope };
  }
  return { value: projected, _worker_phases: phases, _worker_envelope: envelope };
}

function projectSchedulerResult(value, depth = 0) {
  if (value == null || typeof value === 'boolean') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string') return value.slice(0, 2048);
  if (depth >= 4) return '[projected]';
  if (Buffer.isBuffer(value) || ArrayBuffer.isView(value) || value instanceof ArrayBuffer) {
    return { byte_length: Number(value.byteLength) || 0, projected: true };
  }
  if (Array.isArray(value)) {
    const items = value.slice(0, 50).map((item) => projectSchedulerResult(item, depth + 1));
    if (value.length > items.length) items.push({ projected_remaining: value.length - items.length });
    return items;
  }
  if (typeof value === 'object') {
    const out = {};
    const entries = Object.entries(value).slice(0, 64);
    for (const [key, item] of entries) {
      out[String(key).slice(0, 80)] = projectSchedulerResult(item, depth + 1);
    }
    if (Object.keys(value).length > entries.length) out.projected_remaining_keys = Object.keys(value).length - entries.length;
    return out;
  }
  return String(value).slice(0, 256);
}

function _shouldSkipForProviderBackpressure(jobName, brain) {
  try {
    return require('../llm/provider-backpressure').shouldSkipLowPriorityLlmJob({ jobName, brain });
  } catch (err) {
    return { skip: false, reason: 'backpressure_check_failed', error: String(err?.message || err).slice(0, 120) };
  }
}

function supportedSchedulerWorkerJobs() {
  return [
    'ingest',
    'conversation-subscriber',
    'memory-consolidation',
    'note-maintenance',
    'memory-judge',
    'writing-pairs-build',
    'think',
    'jobs',
    'reflect',
    'backfill',
    'daily-backup',
    'brain-retention',
    'connections',
    'model-facts-sync',
    'telemetry:cleanup',
    'agent-benchmark',
    'weekly-eval-loop',
    'helper-rules-probe',
    'deferred:embeddings-init',
    'deferred:temporal-backfill',
    'deferred:skill-reference-sync',
  ];
}

module.exports = {
  closePollAdapters,
  projectSchedulerResult,
  runHelperRulesDelegateFactsRefresh,
  runIngestWithOwnedAdapters,
  runSchedulerJob,
  supportedSchedulerWorkerJobs,
};

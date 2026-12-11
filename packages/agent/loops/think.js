const brain = require('../brain');
const { extractKnowledge, memorySender, memoryDirection } = require('../extraction/knowledge-extractor');
const { resolveVerdicts } = require('../extraction/consolidation');
const { completeForRole } = require('../llm/model-roles');
const { learnEntitiesFromText } = require('../extraction/entity-normalizer');
const { shouldRunLoop, skipped } = require('./loop-precheck');
const runtimeHealth = require('../lib/runtime-health');
const { perfLogsEnabled } = require('../lib/diagnostics-flags');
const errorSink = require('../lib/error-sink');
const { brainWrite } = require('./brain-write');
const { planAgentMemoryCapture } = require('../brain/agent-memory-capture');
const { listUnextractedProjection } = require('../memory/conversation-projection-v2');
const { readSubscriberState } = require('../memory/conversation-subscriber');
const { resolvePlacement } = require('../lib/derivation-home');
const backfillEmbedV2 = require('../embeddings/backfill-embed-v2'); // The one batch resolver
let embeddings;
try { embeddings = require('../embeddings'); } catch { embeddings = null; }

const DEFAULT_BATCH_SIZE = 20;
const LOCAL_MODEL_BATCH_SIZE = 5;
const SKIP_MARK_LIMIT = 200;
// The think job runs inside ONE scheduler request that is killed (and recorded as a timeout)
// at its deadline. Its model calls must stop THIS far before that, leaving time to commit and return.
const THINK_LLM_DEADLINE_MARGIN_MS = 15000;
const THINK_PHASE_LOG_THRESHOLD_MS = Math.max(0, Number(process.env.MEMDA_THINK_PHASE_LOG_THRESHOLD_MS || 1000));
// The trusted-identity resolver for the durable-capture lane. CTM's live scope answer is
// the ONE authority for "which session/repository may this caller write?"; the default client call is
// short (1 s) and bounded. A failure NEVER degrades to a guessed or narrower scope — the planner
// reports the source as deferred, and the existing bounded extraction-attempt ledger retries it.
const AGENT_MEMORY_SCOPE_TIMEOUT_MS = 1000;

// The resolver forwards the candidate's OPTIONAL source binding verbatim beside the
// bounded timeout, so CTM resolves provenance authority for the ACTUAL source rather than the
// caller's current checkout. Memda interprets nothing here: the pair is passed through as given
// (both absent -> the unchanged unbound request), and no prompt body ever reaches this call.
function _defaultAgentMemoryScope(sessionId, options = {}) {
  const { agentMemoryScope } = require('../memory/ctm-context-client');
  const { sourceKey = null, sourceRevision = null } = options || {};
  return agentMemoryScope(sessionId, {
    sourceKey, sourceRevision, timeoutMs: AGENT_MEMORY_SCOPE_TIMEOUT_MS,
  });
}


function resolveThinkBatchSize(opts = {}, env = process.env) {
  const explicit = Number(opts.batchSize ?? env.MEMDA_THINK_BATCH_SIZE);
  if (Number.isFinite(explicit) && explicit > 0) return Math.max(1, Math.min(100, Math.trunc(explicit)));

  let role = {};
  try { role = opts.roleModel || require('../llm/model-roles').resolveRoleModel(brain, { task: 'knowledge-extraction' }); } catch { /* expected: no readable brain here; the hint then uses only opts.model/opts.provider */ }
  const hint = [
    opts.model,
    opts.provider,
    role.providerType,
    role.model,
  ].filter(Boolean).join(' ').toLowerCase();

  if (/(^|[\s/@:_-])(ollama|local|llama|gemma|qwen|mistral|phi)(?=$|[\s/@:_-]|\d)/.test(hint)) {
    return LOCAL_MODEL_BATCH_SIZE;
  }
  return DEFAULT_BATCH_SIZE;
}

// Absolute epoch ms by which think's LLM calls must be done, or null when the run is unbounded.
// An explicit opts.requestDeadlineAt / opts.requestBudgetMs wins (tests, local callers); otherwise the
// request deadline the runtime worker publishes in its execution context (lib/runtime-process-pool.js).
function resolveThinkLlmDeadlineAt(opts = {}, now = Date.now()) {
  const explicit = Number(opts.requestDeadlineAt);
  const budget = Number(opts.requestBudgetMs);
  let requestDeadlineAt = null;
  if (Number.isFinite(explicit) && explicit > 0) requestDeadlineAt = explicit;
  else if (Number.isFinite(budget) && budget > 0) requestDeadlineAt = now + budget;
  else {
    const fromContext = Number(require('../lib/runtime-execution-context').current()?.deadlineAt);
    if (Number.isFinite(fromContext) && fromContext > 0) requestDeadlineAt = fromContext;
  }
  return requestDeadlineAt == null ? null : requestDeadlineAt - THINK_LLM_DEADLINE_MARGIN_MS;
}

// Entity links for everything one tick inserted are planned HERE, read-only, with the shared resolver
// (the same wiring as loops/backfill.js entityLinkBatch) and committed as ONE owner op.
function planThinkEntityLinks(inserted, ownerName) {
  const { getEntityResolver, planEntityLinks } = require('../extraction/entity-link-planner');
  const resolver = getEntityResolver({ db: brain.getDb(), listPeople: brain.listPeople });
  const batch = inserted.map((entry) => ({ id: entry._id, subject: entry.subject, object: entry.object }));
  return planEntityLinks(batch, ownerName, { resolver }).filter((plan) => plan.subject || plan.object);
}

function _phaseMeta(meta = {}) {
  const out = {};
  for (const [key, value] of Object.entries(meta || {})) {
    if (value == null) continue;
    if (typeof value === 'number' || typeof value === 'boolean') out[key] = value;
    else out[key] = String(value).slice(0, 80);
  }
  return out;
}

async function _measurePhase(name, meta, fn) {
  const started = Date.now();
  let ok = false;
  try {
    const result = await fn();
    ok = true;
    return result;
  } catch (error) {
    const durationMs = Date.now() - started;
    runtimeHealth.recordOperation(`think.phase.${name}`, durationMs, { ok: false, error, meta: _phaseMeta(meta) });
    if (perfLogsEnabled()) {
      console.warn(`[think-perf] phase=${name} failed durationMs=${durationMs} error=${error && (error.code || error.name || error.message)}`);
    }
    throw error;
  } finally {
    if (ok) {
      const durationMs = Date.now() - started;
      runtimeHealth.recordOperation(`think.phase.${name}`, durationMs, { ok: true, meta: _phaseMeta(meta) });
      if (perfLogsEnabled() && durationMs >= THINK_PHASE_LOG_THRESHOLD_MS) {
        const details = Object.entries(_phaseMeta(meta)).map(([k, v]) => `${k}=${v}`).join(' ');
        console.log(`[think-perf] phase=${name} durationMs=${durationMs}${details ? ` ${details}` : ''}`);
      }
    }
  }
}

// Provenance stored with each knowledge row: who said it, where, which way, and which model extracted it.
function _entryMetadata(entry, memoriesById, ownerName, model) {
  const first = memoriesById.get((entry.source_memory_ids || [])[0]) || {};
  const out = {
    speaker: memorySender(first, ownerName),
    source: first.source || null,
    direction: memoryDirection(first),
  };
  if (model) out.model = model;
  return out;
}

function _isProjectionRow(mem) {
  return String(mem && mem.id || '').startsWith('conversation-v2:');
}

// Step 1b of ONE think tick, extracted WHOLE so runOnce stays inside its
// function-size budget: automatic durable capture rides the extraction response already in hand — no
// second scheduler, no second model call, no write, no new policy. The parser's own counts come from
// `entries`; the planner (brain/agent-memory-capture.js) re-proves each candidate against the ACTUAL
// stored projection row and CTM is asked ONCE per unique actual source (session + key + full
// revision) — never once per session, and never a session-scope cache across prompts. With no
// parser-accepted candidate this returns BEFORE touching the resolver, so a legacy/mock extractor (or
// a batch with none) makes ZERO CTM scope calls.
//
// Returns plain data: `operations` / `deferredSourceIds` are handed to the SAME owner transaction by
// the caller, and the counters are the capture-stage diagnostics — counts only, no ids,
// content, reasons or credentials.
async function planAutomaticCapture(entries, memoriesById, resolveScope) {
  const candidates = Array.isArray(entries._agentMemory) ? entries._agentMemory : [];
  // The parser's own rejection aggregate (the pre-existing rejected total starts from exactly this).
  const parseRejected = Object.values(entries._agentMemoryRejected || {}).reduce((sum, n) => sum + (Number(n) || 0), 0);
  const result = {
    operations: [], deferredSourceIds: [], candidates: candidates.length,
    parseRejected, planRejected: 0, deferredSources: 0, aggregateRejected: parseRejected,
  };
  if (!candidates.length) return result;
  const plan = await _measurePhase('agent_memory_plan', { candidates: candidates.length }, () => (
    planAgentMemoryCapture({
      getDb: () => brain.getDb(),
      candidates,
      resolveScope,
      sessionOf: (candidate) => {
        const row = memoriesById.get(candidate && candidate.source_id);
        return row && typeof row.session_id === 'string' && row.session_id ? row.session_id : null;
      },
    })
  ));
  result.operations = plan.operations;
  result.deferredSourceIds = Array.isArray(plan.deferredSourceIds) ? plan.deferredSourceIds : [];
  result.planRejected = plan.rejected.length;
  result.deferredSources = result.deferredSourceIds.length;
  result.aggregateRejected = parseRejected + plan.rejected.length;
  if (plan.rejected.length) {
    // Reasons only: a rejected candidate's quote/body is never logged (nor the trusted scope).
    const byReason = {};
    for (const r of plan.rejected) byReason[r.reason] = (byReason[r.reason] || 0) + 1;
    console.log(`[think] refused ${plan.rejected.length} agent-memory candidates: ${JSON.stringify(byReason).replace(/"/g, '')}`);
  }
  if (result.deferredSourceIds.length) {
    // Count only — the source ids themselves stay private to this process.
    console.log(`[think] deferred ${result.deferredSourceIds.length} agent-memory sources (scope unresolved)`);
  }
  return result;
}

async function runOnce(opts = {}) {
  const failures = { classification_writes: 0 };
  // The loop's own precheck — a non-null result IS this tick's result (nothing ran). Extracted whole
  // so `runOnce` stays inside its function-size budget.
  const skip = thinkPrecheckSkipped();
  if (skip) return skip;

  const extractFn = opts.extractFn || extractKnowledge;
  const ownerName = brain.getOwnerName();

  // The derivation home is the only node that runs the two steps whose
  // INPUT is replicated rows — the conversation-projection top-up and rule-based entity
  // learning over every memory's content. Extraction of THIS node's locally ingested pending
  // memories (below) is host-local and stays on every node. `opts.placement` is the test seam;
  // production resolves it from CTM (cached 60 s).
  const placement = opts.placement || await resolvePlacement(opts);
  const derivationHome = placement.home === true;
  const learnEntitiesFn = opts.learnEntitiesFromText || learnEntitiesFromText;
  const listUnextractedProjectionFn = opts.listUnextractedProjection || listUnextractedProjection;

  // Memories outside the extraction allowlist
  // are marked skipped before the batch is selected, so they never count as backlog.
  const skipIds = brain.listMemoriesToSkipExtraction({ limit: SKIP_MARK_LIMIT });
  if (skipIds.length) await brainWrite('markMemoriesExtractionSkipped', skipIds);

  const batchSize = resolveThinkBatchSize(opts);
  const pending = brain.listMemories({ extractionRetryable: true, limit: batchSize });
  // Top the batch up with un-extracted conversation projection rows created at or after
  // the subscriber's first bootstrap. extract_from_ms 0 = never bootstrapped: select none.
  // Projection rows are replicated, so only the derivation home may
  // extract them — a non-home node would re-extract the same transcript N times.
  if (derivationHome && pending.length < batchSize) {
    const sinceMs = readSubscriberState(brain).extract_from_ms;
    if (sinceMs > 0) {
      pending.push(...listUnextractedProjectionFn(brain.getDb(), { sinceMs, limit: batchSize - pending.length }));
    }
  }
  if (pending.length === 0) {
    return { memoriesProcessed: 0, knowledgeExtracted: 0, failures };
  }

  // One abort for every model call of this tick (extraction + verdicts), at request deadline - 15 s.
  const llmDeadlineAt = resolveThinkLlmDeadlineAt(opts);
  const llmBound = llmDeadlineAt == null ? {} : {
    signal: AbortSignal.timeout(Math.max(1, llmDeadlineAt - Date.now())),
    deadlineAt: llmDeadlineAt,
  };

  let knowledgeExtracted = 0;
  let insertedIds = [];
  let rejectedCount = 0;
  let confirmedCount = 0;
  let supersededCount = 0;
  let verdictsDropped = 0;
  let agentMemoryCaptured = 0;
  let agentMemoryRejected = 0;
  // Fixed capture-stage counters, additive on the EXISTING think checkpoint below. They
  // are re-initialized on EVERY tick (never carried over from a previous tick) and hold counts only —
  // no reason strings, candidate/source/scope ids, content, provider response, request or credentials.
  // `committed` stays false until `commitThinkExtraction` RESOLVES, so a tick whose extraction or commit
  // threw still persists committed=false beside its (zeroed or partial) counts.
  let agentMemoryCandidateCount = 0;
  // How many capture OPERATIONS the planner produced this tick — the
  // middle of the three counts the checkpoint's `capture` block reports (inputs seen -> candidates
  // produced -> notes recorded). Count only; no ids, content or reasons.
  let agentMemoryOperationsProduced = 0;
  let agentMemoryParseRejected = 0;
  let agentMemoryPlanRejected = 0;
  let agentMemoryDeferredSources = 0;
  let agentMemoryWriterRejected = 0;
  let agentMemoryCommitted = false;

  try {
    // Step 1: Extract knowledge + classifications (async API call)
    const entries = await _measurePhase('extract', { pending: pending.length }, () => (
      extractFn(pending, ownerName, { model: opts.model, ...llmBound })
    ));
    const classifications = entries._classifications || [];
    const rejected = entries._rejected || [];
    const model = entries._model || null;
    rejectedCount = rejected.length;
    if (rejectedCount > 0) {
      const byReason = {};
      for (const r of rejected) byReason[r.reason] = (byReason[r.reason] || 0) + 1;
      console.log(`[think] rejected ${rejectedCount} triples: ${JSON.stringify(byReason).replace(/"/g, '')}`);
    }
    const memoriesById = new Map(pending.map((m) => [m.id, m]));

    // Step 1b: the automatic durable-capture stage — counts, planner call and logs —
    // lives WHOLE in planAutomaticCapture, which makes NO CTM scope call unless the response carried
    // accepted candidates. A deferred source is neither captured nor done: the bounded
    // extraction-attempt ledger re-runs it.
    const capture = await planAutomaticCapture(entries, memoriesById, opts.resolveAgentMemoryScope || _defaultAgentMemoryScope);
    const agentMemoryOperations = capture.operations;
    const agentMemoryDeferredSourceIds = capture.deferredSourceIds;
    agentMemoryCandidateCount = capture.candidates;
    agentMemoryOperationsProduced = agentMemoryOperations.length;
    agentMemoryParseRejected = capture.parseRejected;
    agentMemoryPlanRejected = capture.planRejected;
    agentMemoryDeferredSources = capture.deferredSources;
    agentMemoryRejected = capture.aggregateRejected;

    // Step 2: one verdict per entry — CONFIRM / SUPERSEDE / ADD — against a bounded candidate set
    // (async: may embed and make one LLM call, so it runs outside the transaction).
    const verdictFn = opts.verdictFn || resolveVerdicts;
    const verdicts = await _measurePhase('verdicts', { entries: entries.length }, () => (
      verdictFn(entries, { brain, completeForRole, ownerName, logger: console, model: opts.model, ...llmBound })
    ));
    verdictsDropped = verdicts._dropped || 0;

    // Step 3: confirm/insert/supersede knowledge + questions + classify + mark done —
    // ONE atomic commit. Once writes route through brainWrite (direct or
    // via the brain owner), a local db.transaction() can't wrap a cross-process call, so a partial
    // failure could write knowledge without marking the memory done (next cycle re-extracts and
    // duplicates it). commitThinkExtraction (packages/agent/loops/brain-custom-writes.js) restores atomicity
    // by running the WHOLE batch as one transaction inside whichever process executes it — this one
    // directly when RW, or the brain owner worker when routed. Verdicts and any confidence-guard
    // question are decided here and travel in the batch as plain data.
    const commitBatch = {
      verdicts: verdicts.map(({ entry, verdict }) => ({
        entry: {
          category: entry.category,
          subject: entry.subject,
          predicate: entry.predicate,
          object: entry.object,
          confidence: entry.confidence ?? 0.5,
          source_memory_ids: entry.source_memory_ids || [],
          metadata: _entryMetadata(entry, memoriesById, ownerName, model),
        },
        verdict,
      })),
      classifications,
      // The capture operations committed inside the SAME transaction. Plain
      // data only — this batch may cross the owner IPC boundary as JSON.
      agentMemoryOperations,
      // A deferred source is deliberately NOT done: the owner marks it failed (attempts + 1) inside
      // the same transaction, so the next tick retries it. It can never appear in both lists.
      deferredMemoryIds: agentMemoryDeferredSourceIds,
      doneMemoryIds: pending.map((mem) => mem.id).filter((id) => !agentMemoryDeferredSourceIds.includes(id)),
    };

    const commitResult = await _measurePhase('db_write', {
      rejected: rejectedCount,
      pending: pending.length,
      entries: entries.length,
      verdicts: verdicts.length,
      classifications: classifications.length,
    }, () => brainWrite('commitThinkExtraction', commitBatch));
    // The commit RESOLVED: this tick's capture stage is committed (it may still have captured nothing).
    agentMemoryCommitted = true;

    insertedIds = commitResult.insertedIds;
    confirmedCount = (commitResult.confirmedIds || []).length;
    supersededCount = (commitResult.supersededIds || []).length;
    knowledgeExtracted = commitResult.knowledgeExtracted;
    agentMemoryCaptured = Number(commitResult.agentMemoryCaptured || 0);
    // Writer refusals (malformed/unsupported/suppressed/revision_required) are counts too: a refused
    // candidate is a processed source, not a failed tick. A stale-revision refusal is NOT counted
    // here — commitThinkExtraction throws for it so the batch retries against the current target
    // (see AGENT_MEMORY_RACE_REASONS), which lands in the catch below instead.
    for (const outcome of commitResult.agentMemoryResults || []) {
      if (outcome && outcome.ok !== true) {
        agentMemoryRejected += 1;
        agentMemoryWriterRejected += 1;
      }
    }
    for (const failure of commitResult.classificationFailures || []) {
      failures.classification_writes += 1;
      errorSink.report('think', 'classification-write', new Error(failure.message), { memory_id: failure.memory_id });
    }

    // Entity links are derived from inserted knowledge, so keep them out of the
    // extraction-status transaction. This shortens the critical SQLite write lock
    // while preserving best-effort entity graph enrichment.
    // Planned in this job, committed by ONE commitEntityLinks owner op per tick (was one
    // linkKnowledgeToEntities owner op per inserted fact, each scanning entities in the single writer).
    await _measurePhase('entity_linking', { entries: insertedIds.length }, async () => {
      if (!insertedIds.length) return;
      try {
        const plans = planThinkEntityLinks(insertedIds, ownerName);
        if (plans.length) await brainWrite('commitEntityLinks', plans);
      } catch (error) {
        errorSink.report('think', 'entity-linking', error, { entries: insertedIds.length });
      }
    });
  } catch (err) {
    console.error('[think] Extraction failed:', err.message);
    await _measurePhase('mark_failed', { pending: pending.length }, async () => {
      const failedProjectionIds = [];
      for (const mem of pending) {
        if (_isProjectionRow(mem)) { failedProjectionIds.push(mem.id); continue; }
        try {
          await brainWrite('updateMemoryExtraction', mem.id, 'failed');
        } catch (updateErr) {
          console.error('[think] Failed to mark memory as failed:', updateErr.message);
        }
      }
      if (failedProjectionIds.length) {
        try {
          await brainWrite('failConversationExtraction', failedProjectionIds);
        } catch (updateErr) {
          console.error('[think] Failed to mark projection rows as failed:', updateErr.message);
        }
      }
    });
  }

  // Step 4a: Learn entities from memory content (rule-based, no API cost)
  // This scans ALL pending content, replicated rows included — the home only.
  await _measurePhase('entity_learning', { pending: pending.length, derivation_home: derivationHome }, () => {
    if (!derivationHome) return;
    for (const mem of pending) {
      if (mem.content && mem.content.length > 50) {
        learnEntitiesFn(mem.content, ownerName);
      }
    }
  }).catch(() => {});

  // Step 4: Compute embeddings for processed memories + new knowledge.
  // Embeddings are optional; if the active provider is in a transient cooldown
  // after restart/sleep, do not spend this think turn probing it again.
  const embeddingHealth = embeddings && typeof embeddings.getEmbeddingProviderHealth === 'function'
    ? embeddings.getEmbeddingProviderHealth()
    : null;
  if (embeddingHealth && embeddingHealth.disabled) {
    await _measurePhase('embeddings.skip_backoff', {
      provider: embeddingHealth.provider,
      retryAfterMs: Math.round(embeddingHealth.retryAfterMs || 0),
    }, () => {});
  } else if (embeddings && embeddings.isAvailable()) {
    try {
      // Only memories with real (non-blank) content are worth a model call.
      // A tick whose pending batch is all-blank content would otherwise still
      // hit batchComputeEmbeddings with a non-empty array of empty strings,
      // needlessly re-arming the local model's GPU residency for zero signal.
      const embeddableMemories = pending.filter(m => !_isProjectionRow(m) && (m.content || '').trim().length > 0);
      if (embeddableMemories.length > 0) {
        // This tick's memories resolve through the one batch resolver —
        // a text already addressed in the content-addressed store costs no provider call, a
        // legacy row is adopted rather than recomputed, and the legacy embedding_map stays
        // dual-written so today's reads keep working. The blank-content filter above is kept
        // (a purely blank batch never reaches the provider).
        const embeddedMemories = await _measurePhase('embeddings.memory', { pending: embeddableMemories.length }, () => (
          backfillEmbedV2.embedEntities('memory', embeddableMemories)
        ));
        if (embeddedMemories.linked > 0) {
          console.log(`[think] Stored ${embeddedMemories.linked} memory embeddings`
            + ` (computed=${embeddedMemories.computed} adopted=${embeddedMemories.adopted} deferred=${embeddedMemories.deferred})`);
        }
      }

      // Embed the rows just committed. Runs here (the process that owns the
      // embedding provider), never inside the commit; a failure is reported and the rows are left
      // for loops/backfill.js embedKnowledgeBatch.
      if (insertedIds.length > 0) {
        try {
          const n = await _measurePhase('embeddings.knowledge', { entries: insertedIds.length }, () => (
            brain.embedKnowledgeRows(insertedIds.map((k) => k._id))
          ));
          if (n > 0) console.log(`[think] Stored ${n} knowledge embeddings`);
        } catch (err) {
          errorSink.report('think', 'knowledge-embed', err, { entries: insertedIds.length });
        }
      }
    } catch (err) {
      console.error('[think] Embedding computation failed (non-fatal):', err.message);
    }
  }

  await _measurePhase('checkpoint', { pending: pending.length, entries: insertedIds.length }, () => brainWrite('upsertCheckpoint', 'think', {
    last_memory_at: pending[pending.length - 1].timestamp,
    metadata: thinkCheckpointMetadata({
      memoriesProcessed: pending.length,
      knowledgeExtracted,
      counters: {
        candidates: agentMemoryCandidateCount, parse_rejected: agentMemoryParseRejected,
        plan_rejected: agentMemoryPlanRejected, deferred_sources: agentMemoryDeferredSources,
        captured: agentMemoryCaptured, writer_rejected: agentMemoryWriterRejected,
        committed: agentMemoryCommitted, operations_produced: agentMemoryOperationsProduced,
      },
    }),
  }));

  return finishThinkTick({
    memoriesProcessed: pending.length, knowledgeExtracted, rejected: rejectedCount, failures,
    confirmed: confirmedCount, superseded: supersededCount, added: insertedIds.length, verdictsDropped,
    agentMemoryCaptured, agentMemoryRejected,
  });
}

// The tick's own log line and return value — extracted whole so `runOnce` stays inside its
// function-size budget. The LOG and the RESULT are deliberately one unit: every number printed is a
// number the caller also receives, so a reader never has to reconcile two lists.
function finishThinkTick(summary) {
  console.log(
    `[think] Processed ${summary.memoriesProcessed} memories, extracted ${summary.knowledgeExtracted} knowledge entries, `
    + `agent_memory_captured=${summary.agentMemoryCaptured} agent_memory_rejected=${summary.agentMemoryRejected} `
    + `write_failures=${summary.failures.classification_writes}`,
  );
  return summary;
}

// The think loop's own precheck, the same shape loops/reflect.js keeps inline: provider
// availability, plus the once-per-status log lines that say the loop paused or resumed. A non-null
// return is the tick's whole result; `null` means the tick runs.
function thinkPrecheckSkipped() {
  // Centralized precheck: provider availability. (We don't pass hasFreshSignal here because think.js
  // still does work — self-resolve questions — even with no new memories.)
  const pre = shouldRunLoop({ loopName: 'think' });
  if (!pre.run) {
    if (pre.reason === 'no-provider' && !runOnce._pauseLogged) {
      console.log('[think] No AI provider available -- pausing');
      runOnce._pauseLogged = true;
    }
    return skipped({ loopName: 'think', reason: pre.reason });
  }
  if (runOnce._pauseLogged) {
    console.log('[think] Provider available -- resuming');
    runOnce._pauseLogged = false;
  }
  return null;
}

// The think checkpoint's metadata JSON for ONE tick — extracted whole so `runOnce` stays inside
// its function-size budget. Two blocks of counts-only capture-stage diagnostics, additive on the
// existing checkpoint:
//   `agent_memory` — the parse/plan/commit stage counters;
//   `capture`       — the three capture stages: INPUTS
//                   SEEN (candidate inputs handed to the planner, the same fact `agent_memory` calls
//                   `candidates`), CANDIDATES PRODUCED (capture operations the planner emitted) and
//                   NOTES RECORDED (notes the commit captured), so a reader can attribute an empty
//                   tick — whether the background capture ever saw an eligible row at all.
// No source ids, content, scope ids, provider response or reason strings are ever persisted here.
function thinkCheckpointMetadata({ memoriesProcessed, knowledgeExtracted, counters }) {
  return JSON.stringify({
    memories_processed: memoriesProcessed,
    knowledge_extracted: knowledgeExtracted,
    agent_memory: {
      candidates: counters.candidates,
      parse_rejected: counters.parse_rejected,
      plan_rejected: counters.plan_rejected,
      deferred_sources: counters.deferred_sources,
      captured: counters.captured,
      writer_rejected: counters.writer_rejected,
      committed: counters.committed,
    },
    capture: {
      inputs_seen: counters.candidates,
      candidates_produced: counters.operations_produced,
      notes_recorded: counters.captured,
    },
  });
}

module.exports = { runOnce, resolveThinkBatchSize, resolveThinkLlmDeadlineAt };

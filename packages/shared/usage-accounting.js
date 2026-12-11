'use strict';

const { normalizeCacheObservation, normalizeTokenUsage, sumTokenUsage } = require('./usage-contract');
const MAX_OBSERVATIONS = 10000;
const TERMINAL = new Set(['completed', 'error', 'failed', 'cancelled', 'stopped', 'terminal']);
const object = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const text = (v) => v === null || v === undefined ? null : String(v);
const num = (v) => typeof v === 'number' && Number.isFinite(v) ? v : null;
const nonNegative = (v) => num(v) !== null && v >= 0 ? v : null;
const bool = (v) => typeof v === 'boolean' ? v : null;
const stamp = (v) => text(v) !== null && !Number.isNaN(Date.parse(v)) ? String(v) : null;
const diag = (code, field, message, evidence = {}) => ({ code, field, message, ...evidence });
const token = (u, canonical, alias) => num(u?.[canonical] ?? u?.[alias]);

function optionAliases(options) {
  return { ...options, sessionId: options.sessionId ?? options.session_id, promptId: options.promptId ?? options.prompt_id, agentRunId: options.agentRunId ?? options.agent_run_id };
}
function makeAttempt(o) {
  for (const field of ['id', 'source_record_id', 'source', 'owner', 'attempt_id', 'response_id', 'logical_call_id', 'source_stream_id', 'session_id', 'origin_prompt_id', 'execution_id', 'agent_run_id', 'parent_agent_run_id', 'requested_model', 'served_model', 'provider']) {
    const fieldValue = o[field];
    if (object(fieldValue) || (typeof fieldValue === 'number' && !Number.isFinite(fieldValue))) throw new TypeError(`${field} must be a scalar identifier`);
  }
  if (o.cost_usd !== null && o.cost_usd !== undefined && nonNegative(o.cost_usd) === null) throw new TypeError('cost_usd must be a non-negative finite number');
  const usage = object(o.usage) ? o.usage : object(o.raw_usage) ? o.raw_usage : {};
  return {
    id: text(o.id ?? o.source_record_id), source_record_id: text(o.source_record_id), source: text(o.source), scope: text(o.scope), route: text(o.route), owner: text(o.owner), attempt_id: text(o.attempt_id), response_id: text(o.response_id), logical_call_id: text(o.logical_call_id), source_stream_id: text(o.source_stream_id), epoch: o.epoch ?? null, sequence: o.sequence ?? null, revision: num(o.revision) ?? 0,
    session_id: text(o.session_id), origin_prompt_id: text(o.origin_prompt_id), execution_id: text(o.execution_id), agent_run_id: text(o.agent_run_id), parent_agent_run_id: text(o.parent_agent_run_id), requested_model: text(o.requested_model), served_model: text(o.served_model), provider: text(o.provider), occurred_at: stamp(o.occurred_at), observed_at: stamp(o.observed_at), status: text(o.status), usage_final: bool(o.usage_final), usage: normalizeTokenUsage(usage, { provider: o.provider, shape: o.usage_shape || (usage.normalization_version ? 'canonical' : undefined) }), cost_usd: nonNegative(o.cost_usd), pricing_basis: text(o.pricing_basis), outcome: text(o.outcome), active: bool(o.active), correction: o.correction === true, correction_reason: text(o.correction_reason ?? o.correctionReason ?? o.reason), retry_of: text(o.retry_of), feature: text(o.feature),
  };
}
function sameFinal(a, b) {
  return JSON.stringify({ usage: a.usage, served_model: a.served_model, provider: a.provider, cost_usd: a.cost_usd, pricing_basis: a.pricing_basis }) === JSON.stringify({ usage: b.usage, served_model: b.served_model, provider: b.provider, cost_usd: b.cost_usd, pricing_basis: b.pricing_basis });
}
function select(existing, candidate, diagnostics) {
  if (!existing || JSON.stringify(existing) === JSON.stringify(candidate)) return existing || candidate;
  if (existing.usage_final === true) {
    // Mirror of the branch below: a later-revision correction already held is not contradicted by its own original arriving second.
    if (existing.correction && existing.correction_reason && existing.revision > candidate.revision) return existing;
    if (candidate.usage_final === true && candidate.correction && candidate.correction_reason && candidate.revision > existing.revision) return candidate;
    if (candidate.usage_final === true && !sameFinal(existing, candidate)) diagnostics.push(diag('conflicting_final_usage', 'usage', 'First final observation was retained.', { owner: existing.owner, attempt_id: existing.attempt_id, rejected_observation_id: candidate.id }));
    return existing;
  }
  return candidate.usage_final === true || candidate.revision > existing.revision ? candidate : existing;
}
function buildGraph(records, runRows, diagnostics) {
  const runs = new Map();
  const cycleRuns = new Set();
  // Explicit run lifecycle owns settlement. A completed model call is not
  // evidence that its agent has stopped making calls or spawning descendants.
  const candidates = [...records, ...runRows];
  const explicitIds = new Set(runRows.map((row) => row.agent_run_id));
  for (const r of candidates) if (r.agent_run_id) {
    if (explicitIds.has(r.agent_run_id) && !runRows.includes(r)) continue;
    const old = runs.get(r.agent_run_id);
    const terminal = TERMINAL.has(r.status);
    const oldTerminal = old && TERMINAL.has(old.status);
    const newer = !old || (terminal && !oldTerminal) ||
      (terminal === oldTerminal && ((r.revision ?? 0) > (old.revision ?? 0) ||
        (r.revision ?? 0) === (old.revision ?? 0) &&
        Date.parse(r.observed_at || r.occurred_at || 0) > Date.parse(old.observed_at || old.occurred_at || 0)));
    if (!newer) continue;
    runs.set(r.agent_run_id, { ...r, parent_agent_run_id: r.parent_agent_run_id ?? old?.parent_agent_run_id ?? null });
  }
  const children = new Map();
  for (const r of runs.values()) if (r.parent_agent_run_id) {
    if (!runs.has(r.parent_agent_run_id)) diagnostics.push(diag('missing_agent_parent', 'parent_agent_run_id', 'Agent parent is missing.', { agent_run_id: r.agent_run_id, parent_agent_run_id: r.parent_agent_run_id }));
    else (children.get(r.parent_agent_run_id) || (children.set(r.parent_agent_run_id, new Set()), children.get(r.parent_agent_run_id))).add(r.agent_run_id);
  }
  function descendants(root) {
    const output = new Set([root]); const visiting = new Set(); let cycle = false;
    const visit = (id) => { if (visiting.has(id)) { cycle = true; return; } visiting.add(id); for (const child of children.get(id) || []) { if (visiting.has(child)) cycle = true; else if (!output.has(child)) { output.add(child); visit(child); } } visiting.delete(id); };
    visit(root);
    if (cycle) {
      cycleRuns.add(root);
      diagnostics.push(diag('agent_parent_cycle', 'parent_agent_run_id', 'Agent graph contains a cycle.', { agent_run_id: root }));
    }
    return output;
  }
  return { runs, descendants, cycleRuns };
}
function usageTotal(records) {
  const totals = sumTokenUsage(records.map((r) => r.usage));
  return { ...totals, known_estimate_usd: Number(records.reduce((n, r) => n + (r.cost_usd ?? 0), 0).toFixed(10)), unpriced_attempts: records.filter((r) => r.cost_usd === null).length, pricing_complete: records.length > 0 && records.every((r) => r.cost_usd !== null) };
}
// Published as a JSON-safe own-key object; opaque provider/model IDs may be any string.
function groups(records, field) {
  const grouped = new Map();
  for (const row of records) {
    const key = String(row[field] ?? 'unknown');
    if (!grouped.has(key)) grouped.set(key, []);
    grouped.get(key).push(row);
  }
  return Object.fromEntries([...grouped].map(([key, rows]) => [key, usageTotal(rows)]));
}
function scoped(r, o) {
  if (o.sessionId !== undefined && r.session_id !== String(o.sessionId)) return false;
  if (o.promptId !== undefined && r.origin_prompt_id !== String(o.promptId)) return false;
  if (o.from !== undefined || o.to !== undefined) { const at = r.occurred_at && Date.parse(r.occurred_at); if (at === null || !Number.isFinite(at) || (o.from && at < Date.parse(o.from)) || (o.to && at > Date.parse(o.to))) return false; }
  return true;
}

function reduceUsageObservations(observations, givenOptions = {}) {
  if (!Array.isArray(observations)) throw new TypeError('observations must be an array');
  if (observations.length > MAX_OBSERVATIONS) throw new RangeError(`observations exceed maximum ${MAX_OBSERVATIONS}`);
  const options = optionAliases(givenOptions); const diagnostics = []; const attempts = new Map(); const aliases = new Map(); const caches = []; const runRows = []; const outcomes = [];
  for (const o of observations) {
    if (!object(o)) throw new TypeError('each observation must be an object');
    if (o.observation_type === 'attempt') {
      const r = makeAttempt(o); if (!r.owner || !r.attempt_id) throw new TypeError('attempt requires owner and attempt_id');
      if (r.origin_prompt_id && !r.session_id) diagnostics.push(diag('missing_attributed_session', 'session_id', 'Attributed attempt has no session.', { attempt_id: r.attempt_id }));
      const sourceAlias = r.provider && r.response_id ? [r.owner, r.provider, r.route ?? '', r.response_id].join('\0') : null;
      const key = sourceAlias && aliases.get(sourceAlias) ? aliases.get(sourceAlias) : [r.owner, r.attempt_id].join('\0'); attempts.set(key, select(attempts.get(key), r, diagnostics)); if (sourceAlias) aliases.set(sourceAlias, key);
    } else if (o.observation_type === 'cache' && object(o.cache ?? o)) {
      caches.push({
        ...normalizeCacheObservation(o.cache ?? o),
        session_id: text(o.session_id), origin_prompt_id: text(o.origin_prompt_id),
        agent_run_id: text(o.agent_run_id), parent_agent_run_id: text(o.parent_agent_run_id),
        occurred_at: stamp(o.occurred_at),
      });
    }
    else if (o.observation_type === 'outcome') outcomes.push({ session_id: text(o.session_id), origin_prompt_id: text(o.origin_prompt_id), agent_run_id: text(o.agent_run_id), outcome: text(o.outcome), occurred_at: stamp(o.occurred_at) });
    else if (o.observation_type === 'agent_run') runRows.push({ session_id: text(o.session_id), origin_prompt_id: text(o.origin_prompt_id), agent_run_id: text(o.agent_run_id), parent_agent_run_id: text(o.parent_agent_run_id), status: text(o.status), active: bool(o.active), usage_final: bool(o.usage_final), revision: num(o.revision) ?? 0, observed_at: stamp(o.observed_at), occurred_at: stamp(o.occurred_at) });
  }
  const scope = options.scope || 'session'; if (!['session', 'prompt_tree', 'agent_direct', 'agent_tree'].includes(scope)) throw new RangeError(`unknown usage scope: ${scope}`);
  if (scope === 'prompt_tree' && options.promptId === undefined) throw new TypeError('prompt_tree requires promptId'); if ((scope === 'agent_direct' || scope === 'agent_tree') && options.agentRunId === undefined) throw new TypeError(`${scope} requires agentRunId`);
  const graph = buildGraph([...attempts.values()].filter((r) => scoped(r, options)), runRows.filter((r) => scoped(r, options)), diagnostics);
  let selected = [...attempts.values()].filter((r) => scoped(r, options));
  if (scope === 'agent_direct') selected = selected.filter((r) => r.agent_run_id === String(options.agentRunId));
  if (scope === 'agent_tree') { const ids = graph.descendants(String(options.agentRunId)); selected = selected.filter((r) => ids.has(r.agent_run_id)); }
  const rootId = scope === 'agent_tree' || scope === 'agent_direct' ? String(options.agentRunId) : null;
  const selectedRunIds = scope === 'agent_tree' ? graph.descendants(rootId) :
    scope === 'agent_direct' ? new Set([rootId]) : new Set(graph.runs.keys());
  const active = [...graph.runs.values()]
    .filter((r) => selectedRunIds.has(r.agent_run_id))
    .filter((r) => r.active === true || (r.active !== false && !TERMINAL.has(r.status)))
    .map((r) => r.agent_run_id);
  const rootActive = rootId !== null ? active.includes(rootId) : active.some((id) => !graph.runs.get(id)?.parent_agent_run_id);
  const pending = active.filter((id) => rootId === null ? !!graph.runs.get(id)?.parent_agent_run_id : id !== rootId);
  const inScope = (r) => scoped(r, options) &&
    (!(scope === 'agent_direct' || scope === 'agent_tree') || selectedRunIds.has(r.agent_run_id));
  const selectedCaches = caches.filter(inScope);
  const selectedOutcomes = outcomes.filter(inScope);
  const selectedRuns = [...graph.runs.values()].filter((r) => selectedRunIds.has(r.agent_run_id));
  const missingFinal = selected.filter((r) => r.usage_final !== true).length;
  const conflicts = diagnostics.filter((d) => d.code === 'conflicting_final_usage').length;
  const orphans = new Set(diagnostics.filter((d) => d.code === 'missing_agent_parent' && selectedRunIds.has(d.agent_run_id)).map((d) => d.agent_run_id));
  const cycle = graph.cycleRuns.size > 0;
  const priced = selected.filter((r) => r.cost_usd !== null);
  const empty = selected.length === 0;
  const sdkOpaque = selected.some((row) => row.scope === 'sdk_main_loop');
  const explicitRuns = new Set(runRows.filter((row) => scoped(row, options)).map((row) => row.agent_run_id));
  const lifecycleUnknown = [...selectedRunIds].filter((id) => !explicitRuns.has(id)).length + selected.filter((row) => !row.agent_run_id).length;
  const incomplete = empty || sdkOpaque || lifecycleUnknown > 0 || missingFinal > 0 || conflicts > 0 || orphans.size > 0 || cycle || rootActive || pending.length > 0;
  return { schema_version: 1, scope, attempts: selected, totals: usageTotal(selected), byModel: groups(selected, 'served_model'), byAgent: groups(selected, 'agent_run_id'), byPrompt: groups(selected, 'origin_prompt_id'), pricing: { known_estimate_usd: usageTotal(priced).known_estimate_usd, unpriced_attempts: selected.length - priced.length, complete: !empty && priced.length === selected.length }, coverage: { known_attempts: selected.length, final_usage_attempts: selected.filter((r) => r.usage_final === true).length, unattributed_attempts: selected.filter((r) => r.origin_prompt_id === null).length, active_descendants: pending.length, lifecycle_unknown_agents: lifecycleUnknown, sdk_tree_visibility: sdkOpaque ? 'unknown' : null, conflicts, orphan_agents: orphans.size }, settlement: { active: rootActive, pending_descendants: pending, awaiting_reconciliation: missingFinal > 0, settled: !incomplete, incomplete, lifecycle_coverage: lifecycleUnknown > 0 ? 'unknown' : 'explicit', incomplete_reason: empty ? 'empty_population' : sdkOpaque ? 'opaque_sdk_tree' : lifecycleUnknown > 0 ? 'missing_run_lifecycle' : missingFinal || conflicts || orphans.size || cycle ? 'missing_final_or_conflict_or_orphan_or_cycle' : rootActive ? 'root_active' : pending.length > 0 ? 'active_descendants' : null }, diagnostics, cache_observations: selectedCaches, outcome_observations: selectedOutcomes, agent_runs: selectedRuns };
}

function deriveCounterIntervals(snapshots, options = {}) {
  if (!Array.isArray(snapshots)) throw new TypeError('snapshots must be an array'); if (snapshots.length > MAX_OBSERVATIONS) throw new RangeError(`snapshots exceed maximum ${MAX_OBSERVATIONS}`);
  const buckets = new Map(); const diagnostics = []; const intervals = []; const aggregate = [];
  for (const row of snapshots) { if (!object(row)) throw new TypeError('each snapshot must be an object'); const key = [row.owner, row.source_stream_id, row.scope, row.epoch].join('\0'); (buckets.get(key) || (buckets.set(key, []), buckets.get(key))).push(row); }
  for (const rows of buckets.values()) { let prior = null; let baselineMissing = false; for (const row of [...rows].sort((a, b) => Number(a.sequence ?? 0) - Number(b.sequence ?? 0) || Date.parse(a.occurred_at || 0) - Date.parse(b.occurred_at || 0))) {
    const input = token(row.usage, 'input_total', 'input'); const output = token(row.usage, 'output_total', 'output'); if (!prior) { if (row.baseline !== true) { baselineMissing = true; aggregate.push({ kind: 'baseline_missing', owner: text(row.owner), source_stream_id: text(row.source_stream_id), scope: text(row.scope), epoch: row.epoch ?? null, sequence: row.sequence ?? null, lifetime_value: input }); } prior = { row, input, output }; continue; }
    if (baselineMissing) { prior = { row, input, output }; continue; }
    const base = { owner: text(row.owner), source_stream_id: text(row.source_stream_id), scope: text(row.scope), epoch: row.epoch ?? null, from: stamp(prior.row.occurred_at), to: stamp(row.occurred_at), model: prior.row.served_model === row.served_model ? text(row.served_model) : null };
    if (row.reset === true) intervals.push({ ...base, usage: input === null || output === null ? null : { input_total: input, output_total: output } });
    else if (input === null || prior.input === null || input < prior.input || (output !== null && prior.output !== null && output < prior.output)) { intervals.push({ ...base, usage: null }); diagnostics.push(diag('counter_discontinuity', 'usage', 'Cumulative counter changed discontinuously.', { owner: row.owner, sequence: row.sequence })); }
    else if (input !== prior.input || output !== prior.output) intervals.push({ ...base, usage: { input_total: input - prior.input, output_total: output === null || prior.output === null ? null : output - prior.output } }); prior = { row, input, output };
  } }
  const known = Array.isArray(options.knownAttempts) ? options.knownAttempts : []; const overlap = [];
  if (known.length && intervals.length) { const evidence = { known_input: known.reduce((n, r) => n + (token(r.usage, 'input_total', 'input') ?? 0), 0), counter_input: intervals.reduce((n, r) => n + (r.usage?.input_total ?? 0), 0) }; overlap.push(evidence); diagnostics.push(diag('counter_attempt_overlap', 'knownAttempts', 'Counters are non-additive without exact coverage mapping.', evidence)); }
  return { intervals, aggregate_only_observations: aggregate, counter_attempt_overlap: overlap, diagnostics };
}

function latencyUnion(rows) { const valid = rows.filter((r) => num(r.start_ms) !== null && num(r.end_ms) !== null && r.end_ms >= r.start_ms).sort((a, b) => a.start_ms - b.start_ms); const merged = []; for (const r of valid) { const last = merged.at(-1); if (last && r.start_ms <= last.end_ms) last.end_ms = Math.max(last.end_ms, r.end_ms); else merged.push({ start_ms: r.start_ms, end_ms: r.end_ms }); } return { model_additive_ms: valid.reduce((n, r) => n + r.end_ms - r.start_ms, 0), wall_union_ms: merged.reduce((n, r) => n + r.end_ms - r.start_ms, 0), intervals: merged }; }
function computeUsageMetrics(attempts, options = {}) {
  if (!Array.isArray(attempts)) throw new TypeError('attempts must be an array'); const reduced = reduceUsageObservations(attempts.map((r) => ({ ...r, observation_type: 'attempt' })), { scope: 'session' }); const cacheCandidates = Array.isArray(options.cacheObservations) ? options.cacheObservations.map((r) => normalizeCacheObservation(r.cache ?? r)) : []; const caches = cacheCandidates.filter((row) => row.valid); const app = caches.filter((r) => r.layer === 'application_response'); const inputCache = caches.filter((r) => r.layer === 'provider_prefix'); const outputCache = caches.filter((r) => r.layer === 'provider_output'); const hits = app.filter((r) => r.decision === 'hit').length; const misses = app.filter((r) => r.decision === 'miss').length; const eligibleMisses = inputCache.filter((r) => ['hit', 'miss', 'partial_hit'].includes(r.decision) && r.direction === 'input' && r.eligible_tokens !== null && r.miss_tokens !== null); const outputHits = outputCache.filter((r) => r.decision === 'hit').length; const outputMisses = outputCache.filter((r) => r.decision === 'miss').length; const outcomesByTask = new Map();
  for (const r of reduced.attempts) { const key = text(r.origin_prompt_id ?? r.prompt_id ?? r.task_id ?? r.attempt_id); if (key) outcomesByTask.set(key, text(r.outcome)); }
  for (const r of options.outcomes || []) { const key = text(r.origin_prompt_id ?? r.prompt_id ?? r.task_id ?? r.attempt_id); if (key) outcomesByTask.set(key, text(r.outcome)); } const outcomes = { verified_success: 0, failure: 0, unknown: 0 }; for (const result of outcomesByTask.values()) { if (result === 'verified_success') outcomes.verified_success++; else if (result === 'failure') outcomes.failure++; else outcomes.unknown++; }
  const priced = reduced.attempts.filter((r) => r.cost_usd !== null); const knownCost = priced.reduce((n, r) => n + r.cost_usd, 0); const retry = new Map(); for (const r of reduced.attempts) { const key = r.retry_of || r.logical_call_id; if (key && (r.retry_of || r.feature === 'repair')) (retry.get(key) || (retry.set(key, []), retry.get(key))).push(r); }
  return { schema_version: 1, attempts: reduced.attempts, usage: reduced.totals, by_model: reduced.byModel, by_agent: reduced.byAgent, cache: { invalid_observations: cacheCandidates.length - caches.length, input_cache_read_ratio: reduced.totals.input_total === null || reduced.totals.input_total === 0 || reduced.totals.cache_read_input === null ? null : reduced.totals.cache_read_input / reduced.totals.input_total, input_cache_read_denominator: { attempts: reduced.attempts.length, tokens: reduced.totals.input_total }, eligible_input_misses: eligibleMisses.length ? eligibleMisses.reduce((n, r) => n + (r.miss_tokens ?? r.eligible_tokens), 0) : null, eligible_input_miss_denominator: eligibleMisses.length === 0 ? null : { lookups: eligibleMisses.length, eligible_tokens: eligibleMisses.reduce((n, r) => n + r.eligible_tokens, 0), unknown_lookups: inputCache.length - eligibleMisses.length }, cache_write_ttl_separate: true, response_hit_ratio: hits + misses === 0 ? null : hits / (hits + misses), response_lookup_denominator: app.length ? { hits, misses, bypass_or_disabled_or_unknown: app.length - hits - misses } : null, reused_response_tokens: app.length && app.every((r) => num(r.reused_response_tokens) !== null) ? app.reduce((n, r) => n + r.reused_response_tokens, 0) : null, provider_output_cache_reuse_ratio: outputHits + outputMisses === 0 ? null : outputHits / (outputHits + outputMisses) }, reasoning: { ratio: reduced.totals.reasoning_output === null || reduced.totals.output_total === null || reduced.totals.output_total === 0 ? null : reduced.totals.reasoning_output / reduced.totals.output_total, denominator: { attempts: reduced.attempts.length, output_tokens: reduced.totals.output_total } }, retry_repair_cost: [...retry].map(([key, rows]) => ({ key, known_estimate_usd: rows.reduce((n, r) => n + (r.cost_usd ?? 0), 0), attempts: rows.length, unpriced_attempts: rows.filter((row) => row.cost_usd === null).length, complete: rows.every((row) => row.cost_usd !== null) })), cost: { known_estimate_usd: knownCost, complete: reduced.attempts.length > 0 && priced.length === reduced.attempts.length, per_verified_success_usd: outcomes.verified_success === 0 || priced.length !== reduced.attempts.length ? null : knownCost / outcomes.verified_success, outcomes }, coverage: reduced.coverage, diagnostics: reduced.diagnostics, latency: Array.isArray(options.latency) ? latencyUnion(options.latency) : { model_additive_ms: null, wall_union_ms: null, intervals: [], missing_intervals: reduced.attempts.length } };
}
module.exports = { reduceUsageObservations, computeUsageMetrics, deriveCounterIntervals };

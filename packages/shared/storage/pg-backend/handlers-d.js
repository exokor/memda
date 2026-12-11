// @a4-section pg-backend/handlers-d mode=object (46 members of object HANDLERS) -- moved verbatim from ../pg-backend.js (V lines 7752-8891) by tools/split-section.js. Edit the body
// normally; after any edit run `node tools/split-section.js rebuild <entry>` (see docs/contributing/split-files.md).
module.exports = function a4Section(srv) { // @a4-prelude-begin
'use strict';
const require = srv.$require;
let HANDLERS, MODEL_SCORECARD_AGG, PERSONA_UPDATE_COLS, PERSON_ALLOWED_FIELDS, VALID_MODEL_ROUTING_ROUTE_SOURCES,
  benchmarkRunMetaSelect, benchmarkRunSelect, boundedCollectionRows, classifyPromptDomain,
  cleanSessionModelPreferenceInput, cleanSessionSmartRoutingPreferenceInput, cleanSmartRoutingSummaryInput,
  evalDaysCutoff, isLocalFreeUsageProvider, ledgerFiniteNumber, ledgerMetadataText, ledgerNonNegativeInt,
  modelRoutingJsonOrNull, modelRoutingRouteRowToPublic, modelRoutingRouteSelect, modelRoutingStringOrNull,
  modelUsageLedgerSelect, normalizeLedgerTokens, normalizeModelRoutingPolicyId, parseLedgerRow,
  parseRuntimeTaskRow, pendingQuestionSelect, peopleSelect, personaSelect, pgCurrentHostedInstanceId,
  pgHostedToken, pgModelUsageWhere, promptSelect, resolveSessionTokenIdentity, runtimeJsonArray,
  runtimeJsonObject, runtimeTaskSelect, runtimeWorkItemPublic, runtimeWorkItemSelect, sanitizeDiagnosticDetails,
  sessionDiagnosticSelect, smartRoutingSummaryRow, smartRoutingSummarySelect, withPgTx;
srv.$mirrors({
  HANDLERS: (v) => { HANDLERS = v; }, MODEL_SCORECARD_AGG: (v) => { MODEL_SCORECARD_AGG = v; },
  PERSONA_UPDATE_COLS: (v) => { PERSONA_UPDATE_COLS = v; },
  PERSON_ALLOWED_FIELDS: (v) => { PERSON_ALLOWED_FIELDS = v; },
  VALID_MODEL_ROUTING_ROUTE_SOURCES: (v) => { VALID_MODEL_ROUTING_ROUTE_SOURCES = v; },
  benchmarkRunMetaSelect: (v) => { benchmarkRunMetaSelect = v; },
  benchmarkRunSelect: (v) => { benchmarkRunSelect = v; },
  boundedCollectionRows: (v) => { boundedCollectionRows = v; },
  classifyPromptDomain: (v) => { classifyPromptDomain = v; },
  cleanSessionModelPreferenceInput: (v) => { cleanSessionModelPreferenceInput = v; },
  cleanSessionSmartRoutingPreferenceInput: (v) => { cleanSessionSmartRoutingPreferenceInput = v; },
  cleanSmartRoutingSummaryInput: (v) => { cleanSmartRoutingSummaryInput = v; },
  evalDaysCutoff: (v) => { evalDaysCutoff = v; },
  isLocalFreeUsageProvider: (v) => { isLocalFreeUsageProvider = v; },
  ledgerFiniteNumber: (v) => { ledgerFiniteNumber = v; },
  ledgerMetadataText: (v) => { ledgerMetadataText = v; },
  ledgerNonNegativeInt: (v) => { ledgerNonNegativeInt = v; },
  modelRoutingJsonOrNull: (v) => { modelRoutingJsonOrNull = v; },
  modelRoutingRouteRowToPublic: (v) => { modelRoutingRouteRowToPublic = v; },
  modelRoutingRouteSelect: (v) => { modelRoutingRouteSelect = v; },
  modelRoutingStringOrNull: (v) => { modelRoutingStringOrNull = v; },
  modelUsageLedgerSelect: (v) => { modelUsageLedgerSelect = v; },
  normalizeLedgerTokens: (v) => { normalizeLedgerTokens = v; },
  normalizeModelRoutingPolicyId: (v) => { normalizeModelRoutingPolicyId = v; },
  parseLedgerRow: (v) => { parseLedgerRow = v; }, parseRuntimeTaskRow: (v) => { parseRuntimeTaskRow = v; },
  pendingQuestionSelect: (v) => { pendingQuestionSelect = v; }, peopleSelect: (v) => { peopleSelect = v; },
  personaSelect: (v) => { personaSelect = v; },
  pgCurrentHostedInstanceId: (v) => { pgCurrentHostedInstanceId = v; },
  pgHostedToken: (v) => { pgHostedToken = v; }, pgModelUsageWhere: (v) => { pgModelUsageWhere = v; },
  promptSelect: (v) => { promptSelect = v; },
  resolveSessionTokenIdentity: (v) => { resolveSessionTokenIdentity = v; },
  runtimeJsonArray: (v) => { runtimeJsonArray = v; }, runtimeJsonObject: (v) => { runtimeJsonObject = v; },
  runtimeTaskSelect: (v) => { runtimeTaskSelect = v; },
  runtimeWorkItemPublic: (v) => { runtimeWorkItemPublic = v; },
  runtimeWorkItemSelect: (v) => { runtimeWorkItemSelect = v; },
  sanitizeDiagnosticDetails: (v) => { sanitizeDiagnosticDetails = v; },
  sessionDiagnosticSelect: (v) => { sessionDiagnosticSelect = v; },
  smartRoutingSummaryRow: (v) => { smartRoutingSummaryRow = v; },
  smartRoutingSummarySelect: (v) => { smartRoutingSummarySelect = v; }, withPgTx: (v) => { withPgTx = v; },
});
srv.$members(() => ({
// @a4-prelude-end
  async updateSessionTokens(pool, [sessionId, summary]) {
    if (!sessionId || !summary) return undefined;
    const totalTokens = Math.max(0, Math.round(Number(summary.total) || 0));
    if (summary.exact && totalTokens <= 0) return undefined;
    let breakdownObj = summary.breakdown && typeof summary.breakdown === 'object' && !Array.isArray(summary.breakdown)
      ? { ...summary.breakdown }
      : null;
    const rawCost = summary.costUsd ?? summary.cost;
    const cost = rawCost == null ? null : Number(rawCost);
    if (Number.isFinite(cost) && cost >= 0) {
      breakdownObj = breakdownObj || {};
      breakdownObj.costUsd = cost;
      if (summary.costSource || summary.cost_source) breakdownObj.costSource = summary.costSource || summary.cost_source;
      if (summary.costFormula || summary.cost_formula) breakdownObj.costFormula = summary.costFormula || summary.cost_formula;
    }
    const breakdown = breakdownObj ? JSON.stringify(breakdownObj) : null;
    const { ctmId, agentId } = await resolveSessionTokenIdentity(pool, sessionId);
    const tokensUpdatedAt = new Date().toISOString();
    await pool.query(
      `INSERT INTO ctm.ctm_sessions (id, updated_at)
       VALUES ($1, to_char(now(), 'YYYY-MM-DD HH24:MI:SS'))
       ON CONFLICT (id) DO UPDATE SET updated_at = to_char(now(), 'YYYY-MM-DD HH24:MI:SS')`,
      [ctmId],
    );
    await pool.query(
      `INSERT INTO ctm.agent_sessions
         (agent_session_id, ctm_session_id, tokens_total, tokens_ctx, tokens_window, tokens_exact, tokens_breakdown, tokens_updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       ON CONFLICT (agent_session_id) DO UPDATE SET
         ctm_session_id = COALESCE(agent_sessions.ctm_session_id, excluded.ctm_session_id),
         tokens_total = CASE
           WHEN excluded.tokens_exact = 1 OR COALESCE(agent_sessions.tokens_exact, 0) <> 1 THEN excluded.tokens_total
           ELSE agent_sessions.tokens_total
         END,
         tokens_ctx = CASE
           WHEN excluded.tokens_exact = 1 OR COALESCE(agent_sessions.tokens_exact, 0) <> 1 THEN excluded.tokens_ctx
           ELSE agent_sessions.tokens_ctx
         END,
         tokens_window = CASE
           WHEN excluded.tokens_exact = 1 OR COALESCE(agent_sessions.tokens_exact, 0) <> 1 THEN excluded.tokens_window
           ELSE agent_sessions.tokens_window
         END,
         tokens_exact = CASE
           WHEN excluded.tokens_exact = 1 OR COALESCE(agent_sessions.tokens_exact, 0) <> 1 THEN excluded.tokens_exact
           ELSE agent_sessions.tokens_exact
         END,
         tokens_breakdown = CASE
           WHEN excluded.tokens_exact = 1 OR COALESCE(agent_sessions.tokens_exact, 0) <> 1 THEN excluded.tokens_breakdown
           ELSE agent_sessions.tokens_breakdown
         END,
         tokens_updated_at = CASE
           WHEN excluded.tokens_exact = 1 OR COALESCE(agent_sessions.tokens_exact, 0) <> 1 THEN excluded.tokens_updated_at
           ELSE agent_sessions.tokens_updated_at
         END,
         updated_at = to_char(now(), 'YYYY-MM-DD HH24:MI:SS')`,
      [agentId,
        ctmId,
        totalTokens,
        summary.exact && summary.ctx != null ? Math.max(0, Math.round(Number(summary.ctx) || 0)) : null,
        Math.max(0, Math.round(Number(summary.ctxWindow) || 0)),
        summary.exact ? 1 : 0,
        breakdown,
        tokensUpdatedAt],
    );
    return undefined; // db.js updateSessionTokens returns undefined
  },
  async getSessionTokens(pool, [sessionId]) {
    if (!sessionId) return null;
    const { rows } = await pool.query(
      `SELECT tokens_total::int AS tokens_total, tokens_ctx::int AS tokens_ctx,
              tokens_window::int AS tokens_window, tokens_exact::int AS tokens_exact,
              tokens_breakdown, tokens_updated_at
         FROM ctm.agent_sessions
        WHERE (agent_session_id = $1 OR ctm_session_id = $1)
          AND tokens_total IS NOT NULL
        ORDER BY COALESCE(NULLIF(tokens_updated_at, ''), updated_at, created_at) DESC
        LIMIT 1`,
      [sessionId]);
    return rows[0] || null;
  },
  // --- eval_benchmark_runs ---
  async insertBenchmarkResult(pool, [input = {}, forcedId]) {
    const provider = typeof input.provider === 'string' ? input.provider.trim() : input.provider;
    const model = typeof input.model === 'string' ? input.model.trim() : input.model;
    // brain.js: isInvalidBenchmarkResult(normalized) → return null (no row written).
    if (!provider || !model || provider === 'unknown' || model === 'unknown') return null;
    const id = forcedId != null ? String(forcedId) : (input.id || require('crypto').randomUUID());
    await pool.query(
      `INSERT INTO memda.eval_benchmark_runs
         (id, run_id, suite, benchmark_id, provider, model, prompt, response, trait_score, judge_score,
          composite_score, latency_ms, cost_estimate, error, cost_dollars, tests_before, tests_after,
          total_tests, dimensions_json, model_metadata_json, input_tokens, output_tokens, gen_tok_per_sec,
          sample_id, dataset_version, dataset_hash, prompt_hash, system_prompt_hash, repo_sha,
          scorer_version, evaluator_version, scoring_method, run_config_json, eval_manifest_json,
          artifact_path, model_snapshot, temperature, seed, trusted, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,
               $26,$27,$28,$29,$30,$31,$32,$33,$34,$35,$36,$37,$38,$39,
               to_char(now(), 'YYYY-MM-DD HH24:MI:SS'))
       ON CONFLICT (id) DO UPDATE SET
         run_id = excluded.run_id, suite = excluded.suite, benchmark_id = excluded.benchmark_id,
         provider = excluded.provider, model = excluded.model, prompt = excluded.prompt,
         response = excluded.response, trait_score = excluded.trait_score, judge_score = excluded.judge_score,
         composite_score = excluded.composite_score, latency_ms = excluded.latency_ms,
         cost_estimate = excluded.cost_estimate, error = excluded.error, cost_dollars = excluded.cost_dollars,
         tests_before = excluded.tests_before, tests_after = excluded.tests_after,
         total_tests = excluded.total_tests, dimensions_json = excluded.dimensions_json,
         model_metadata_json = excluded.model_metadata_json, input_tokens = excluded.input_tokens,
         output_tokens = excluded.output_tokens, gen_tok_per_sec = excluded.gen_tok_per_sec,
         sample_id = excluded.sample_id, dataset_version = excluded.dataset_version,
         dataset_hash = excluded.dataset_hash, prompt_hash = excluded.prompt_hash,
         system_prompt_hash = excluded.system_prompt_hash, repo_sha = excluded.repo_sha,
         scorer_version = excluded.scorer_version, evaluator_version = excluded.evaluator_version,
         scoring_method = excluded.scoring_method, run_config_json = excluded.run_config_json,
         eval_manifest_json = excluded.eval_manifest_json, artifact_path = excluded.artifact_path,
         model_snapshot = excluded.model_snapshot, temperature = excluded.temperature,
         seed = excluded.seed, trusted = excluded.trusted,
         created_at = to_char(now(), 'YYYY-MM-DD HH24:MI:SS')`,
      [
        id, input.runId, input.suite, input.promptId, provider, model, input.prompt,
        input.response || null, input.traitScore ?? null, input.judgeScore ?? null,
        input.compositeScore ?? null, input.latencyMs || null, input.costEstimate || null,
        input.error || null, input.costDollars ?? null, input.testsBefore ?? null, input.testsAfter ?? null,
        input.totalTests ?? null, input.dimensionsJson || null, input.modelMetadataJson || null,
        input.inputTokens ?? null, input.outputTokens ?? null, input.genTokPerSec ?? null,
        input.sampleId || null, input.datasetVersion || null, input.datasetHash || null,
        input.promptHash || null, input.systemPromptHash || null, input.repoSha || null,
        input.scorerVersion || null, input.evaluatorVersion || null, input.scoringMethod || null,
        input.runConfigJson || null, input.evalManifestJson || null, input.artifactPath || null,
        input.modelSnapshot || null, input.temperature ?? null, input.seed ?? null, input.trusted ? 1 : 0,
      ],
    );
    return id; // brain.js insertBenchmarkResult returns the id string
  },
  async getBenchmarkResults(pool, [{ suite, days, run_id, limit, view } = {}] = []) {
    const meta = view === 'meta';
    let sql = `SELECT ${meta ? benchmarkRunMetaSelect('r') : benchmarkRunSelect('r')} FROM memda.eval_benchmark_runs r WHERE 1=1`;
    const params = [];
    if (suite) { params.push(suite); sql += ` AND r.suite = $${params.length}`; }
    if (run_id) { params.push(run_id); sql += ` AND r.run_id = $${params.length}`; }
    if (days) {
      params.push(String(days));
      sql += ` AND r.created_at >= to_char(now() - ($${params.length} || ' days')::interval, 'YYYY-MM-DD HH24:MI:SS')`;
    }
    sql += ' ORDER BY r.created_at DESC';
    if (meta) {
      const boundedLimit = Math.min(Math.max(Number(limit) || 500, 1), 1000);
      params.push(boundedLimit + 1);
      sql += ` LIMIT $${params.length}`;
    }
    const { rows } = await pool.query(sql, params);
    const boundedLimit = Math.min(Math.max(Number(limit) || 500, 1), 1000);
    return meta ? boundedCollectionRows(rows, boundedLimit) : rows;
  },
  // --- model_evaluations ---
  async insertModelEvaluation(pool, [input = {}]) {
    const {
      modelRegistryId, taskType, qualityScore, latencyMs, inputTokens,
      outputTokens, costEstimate, wasSelected, quorumId,
    } = input;
    const { rows } = await pool.query(
      `INSERT INTO memda.model_evaluations
         (model_registry_id, task_type, quality_score, latency_ms, input_tokens,
          output_tokens, cost_estimate, was_selected, quorum_id, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9,
          to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS'))
       RETURNING id::int AS id`,
      [modelRegistryId, taskType, qualityScore || null, latencyMs || null,
        inputTokens || null, outputTokens || null, costEstimate || null,
        wasSelected ? 1 : 0, quorumId || null],
    );
    return rows[0].id;
  },
  async getModelScorecard(pool, [modelRegistryId, days = 30]) {
    const cutoff = evalDaysCutoff(days);
    const params = [modelRegistryId];
    let where = 'model_registry_id = $1';
    if (cutoff) { params.push(cutoff); where += ` AND created_at >= $${params.length}`; }
    const { rows } = await pool.query(
      `SELECT ${MODEL_SCORECARD_AGG} FROM memda.model_evaluations WHERE ${where}`, params);
    return rows[0];
  },
  async getModelScorecardForTask(pool, [modelRegistryId, taskType, days = 30]) {
    const cutoff = evalDaysCutoff(days);
    const params = [modelRegistryId, taskType];
    let where = 'model_registry_id = $1 AND task_type = $2';
    if (cutoff) { params.push(cutoff); where += ` AND created_at >= $${params.length}`; }
    const { rows } = await pool.query(
      `SELECT ${MODEL_SCORECARD_AGG} FROM memda.model_evaluations WHERE ${where}`, params);
    return rows[0];
  },
  async getModelScorecardsBatch(pool, [days = 30]) {
    const cutoff = evalDaysCutoff(days);
    const params = [];
    let where = '';
    if (cutoff) { params.push(cutoff); where = `WHERE created_at >= $${params.length}`; }
    const { rows } = await pool.query(
      `SELECT model_registry_id AS id, ${MODEL_SCORECARD_AGG}
       FROM memda.model_evaluations ${where}
       GROUP BY model_registry_id`, params);
    const map = new Map();
    for (const row of rows) {
      const id = row.id;
      delete row.id;
      map.set(id, row);
    }
    return map;
  },
  async getModelEvaluationTimeline(pool, [modelRegistryId, days = 30]) {
    const cutoff = evalDaysCutoff(days);
    const params = [modelRegistryId];
    let where = 'model_registry_id = $1';
    if (cutoff) { params.push(cutoff); where += ` AND created_at >= $${params.length}`; }
    const { rows } = await pool.query(
      `SELECT substr(created_at, 1, 10) AS day,
              AVG(quality_score)::float8 AS avg_quality,
              COUNT(*)::int AS evals
       FROM memda.model_evaluations
       WHERE ${where}
       GROUP BY substr(created_at, 1, 10)
       ORDER BY day`, params);
    return rows;
  },
  // --- model_routing_policy_routes ---
  async listModelRoutingPolicyRoutes(pool, [policyId, source]) {
    const id = normalizeModelRoutingPolicyId(policyId);
    const normalizedSource = source ? String(source).trim().toLowerCase() : null;
    const { rows } = normalizedSource
      ? await pool.query(
        `SELECT ${modelRoutingRouteSelect('r')} FROM memda.model_routing_policy_routes r
           WHERE r.policy_id = $1 AND r.source = $2 ORDER BY r.route_order`,
        [id, normalizedSource])
      : await pool.query(
        `SELECT ${modelRoutingRouteSelect('r')} FROM memda.model_routing_policy_routes r
           WHERE r.policy_id = $1 ORDER BY r.source, r.route_order`,
        [id]);
    return rows.map(modelRoutingRouteRowToPublic);
  },
  async hasModelRoutingPolicyRoutes(pool, [policyId, source]) {
    const id = normalizeModelRoutingPolicyId(policyId);
    const normalizedSource = String(source || 'effective').trim().toLowerCase();
    const { rows } = await pool.query(
      `SELECT 1 FROM memda.model_routing_policy_routes
         WHERE policy_id = $1 AND source = $2 AND enabled = 1 LIMIT 1`,
      [id, normalizedSource]);
    return rows.length > 0;
  },
  async replaceModelRoutingPolicyRoutes(pool, [policyId, source, routes]) {
    return withPgTx(pool, async (pool) => { // ONE transaction (`pool` below is its client): a failed insert never leaves the list half-written
      const id = normalizeModelRoutingPolicyId(policyId);
      const normalizedSource = String(source || '').trim().toLowerCase();
      if (!VALID_MODEL_ROUTING_ROUTE_SOURCES.has(normalizedSource)) {
        throw new Error(`Invalid model routing route source: ${source}`);
      }
      // The routes table FK-references model_routing_policies, so the policy row must exist; schema-port drops
      // SQLite DEFAULTs, so the NOT NULL mode/cli_tail_enabled/finalization_fallback_enabled columns are explicit.
      await pool.query(
        `INSERT INTO memda.model_routing_policies
           (id, mode, cli_tail_enabled, finalization_fallback_enabled, last_generated_at, updated_at)
         VALUES ($1, 'smart', 1, 1, NULL, to_char(now(), 'YYYY-MM-DD HH24:MI:SS'))
         ON CONFLICT (id) DO NOTHING`,
        [id]);
      const now = new Date().toISOString();
      await pool.query(
        'DELETE FROM memda.model_routing_policy_routes WHERE policy_id = $1 AND source = $2',
        [id, normalizedSource]);
      const insertSql = `INSERT INTO memda.model_routing_policy_routes
          (policy_id, source, route_order, provider_id, provider_type, runtime_type,
           provider_name, label, model_registry_id, model_id, role, candidate_source,
           connection_kind, route_policy, runtime_access, health_status, health_json,
           reason, score, enabled, generated_at, updated_at, metadata_json)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23)`;
      let count = 0;
      const list = Array.isArray(routes) ? routes : [];
      for (let index = 0; index < list.length; index += 1) {
        const route = list[index];
        if (!route) continue;
        const providerType = modelRoutingStringOrNull(route.provider_type || route.providerType || route.type);
        if (!providerType) continue;
        const order = count + 1;
        const health = route.health || (route.health_status ? { status: route.health_status } : null);
        const metadata = { ...(route.metadata && typeof route.metadata === 'object' ? route.metadata : {}) };
        if (route.excluded_reason && metadata.excluded_reason === undefined) metadata.excluded_reason = route.excluded_reason;
        if (route.reason && metadata.reason === undefined) metadata.reason = route.reason;
        // eslint-disable-next-line no-await-in-loop
        await pool.query(insertSql, [
          id,
          normalizedSource,
          Number.isFinite(order) ? Math.max(1, Math.trunc(order)) : index + 1,
          modelRoutingStringOrNull(route.provider_id || route.providerId),
          providerType,
          modelRoutingStringOrNull(route.runtime_type || route.runtimeType || providerType),
          modelRoutingStringOrNull(route.provider_name || route.providerName),
          modelRoutingStringOrNull(route.label || route.provider_name || route.providerName || providerType),
          modelRoutingStringOrNull(route.model_registry_id || route.modelRegistryId),
          modelRoutingStringOrNull(route.model_id || route.modelId || route.model),
          modelRoutingStringOrNull(route.role || (order === 1 ? 'primary' : 'fallback')),
          modelRoutingStringOrNull(route.candidate_source || route.candidateSource || route.source),
          modelRoutingStringOrNull(route.connection_kind || route.connectionKind),
          modelRoutingStringOrNull(route.route_policy || route.routePolicy),
          modelRoutingStringOrNull(route.runtime_access || route.runtimeAccess),
          modelRoutingStringOrNull(route.health_status || (health && health.status)),
          modelRoutingJsonOrNull(health),
          modelRoutingStringOrNull(route.reason || route.excluded_reason || route.excludedReason),
          route.score == null ? null : Number(route.score),
          route.enabled === false || route.enabled === 0 ? 0 : 1,
          route.generated_at || route.generatedAt || now,
          now,
          modelRoutingJsonOrNull(Object.keys(metadata).length ? metadata : null),
        ]);
        count += 1;
      }
      return { policy_id: id, source: normalizedSource, count };
    });
  },
  // --- model_usage_ledger ---
  async recordModelUsage(pool, [input = {}, forcedId]) {
    const {
      id, occurredAt, source = 'memda.chat', feature, sessionId, branchId, messageId,
      requestId, providerType, providerId, modelId, modelRegistryId, gatewayType, routeLabel,
      usage, inputTokens, outputTokens, cachedInputTokens, reasoningOutputTokens,
      latencyMs, stopReason, status, errorType, costUsd, costSource, metadata,
      workflowId, workflowRunId, workflowNodeId, reasoningEffort,
    } = input;
    const normalizedSource = String(source || 'memda.chat').trim() || 'memda.chat';
    const normalizedRequestId = requestId == null ? null : String(requestId).trim();
    if (normalizedRequestId) {
      const dup = await pool.query(
        `SELECT ${modelUsageLedgerSelect('m')} FROM memda.model_usage_ledger m WHERE m.source = $1 AND m.request_id = $2`,
        [normalizedSource, normalizedRequestId]);
      if (dup.rows[0]) return { ...parseLedgerRow(dup.rows[0]), duplicate: true };
    }
    const tokens = normalizeLedgerTokens({ usage, inputTokens, outputTokens, cachedInputTokens, reasoningOutputTokens });
    const explicitCost = ledgerFiniteNumber(costUsd);
    // Explicit-cost branch: estimate mirrors the input, so every `X || estimate.X`
    // in brain.js collapses to `X || null`.
    const localFree = isLocalFreeUsageProvider(providerType) && (explicitCost == null || explicitCost === 0);
    const finalCostUsd = localFree ? 0 : explicitCost;
    const finalCostSource = localFree ? 'local_free' : (explicitCost != null ? (costSource || 'explicit') : (costSource || null));
    const costFormula = localFree ? 'local_free' : (explicitCost != null ? (costSource || 'explicit') : null);
    let rowMetadata = metadata;
    if (costFormula && (rowMetadata == null || (typeof rowMetadata === 'object' && !Array.isArray(rowMetadata)))) {
      rowMetadata = { ...(rowMetadata || {}), cost_formula: costFormula };
    }
    const rowId = forcedId != null ? String(forcedId) : (id || require('crypto').randomUUID());
    await pool.query(
      `INSERT INTO memda.model_usage_ledger (
        id, occurred_at, source, feature, session_id, branch_id, message_id, request_id,
        provider_type, provider_id, model_id, model_registry_id, gateway_type, route_label,
        input_tokens, output_tokens, total_tokens, cached_input_tokens, reasoning_output_tokens,
        latency_ms, stop_reason, status, error_type, cost_usd, cost_source,
        workflow_id, workflow_run_id, workflow_node_id, reasoning_effort, metadata, created_at
      ) VALUES (
        $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,
        $26,$27,$28,$29,$30,
        to_char(now(), 'YYYY-MM-DD HH24:MI:SS')
      ) ON CONFLICT (id) DO NOTHING`,
      [
        rowId, occurredAt || new Date().toISOString(), normalizedSource, feature || null,
        sessionId || null, branchId || null, messageId || null, normalizedRequestId || null,
        providerType || null, providerId || null, modelId || null, modelRegistryId || null,
        gatewayType || null, routeLabel || null,
        tokens.inputTokens, tokens.outputTokens, tokens.totalTokens, tokens.cachedInputTokens, tokens.reasoningOutputTokens,
        latencyMs == null ? null : ledgerNonNegativeInt(latencyMs),
        stopReason || null, status || 'success', errorType || null,
        finalCostUsd, finalCostSource,
        workflowId || null, workflowRunId || null, workflowNodeId || null, reasoningEffort || null,
        ledgerMetadataText(rowMetadata),
      ]);
    const back = await pool.query(
      `SELECT ${modelUsageLedgerSelect('m')} FROM memda.model_usage_ledger m WHERE m.id = $1`, [rowId]);
    return parseLedgerRow(back.rows[0] || null);
  },
  async getModelUsageLedgerEntry(pool, [id]) {
    const { rows } = await pool.query(
      `SELECT ${modelUsageLedgerSelect('m')} FROM memda.model_usage_ledger m WHERE m.id = $1`, [id]);
    return parseLedgerRow(rows[0] || null);
  },
  async totalModelUsage(pool, [filters = {}]) {
    const { where, params } = pgModelUsageWhere(filters || {});
    const { rows } = await pool.query(
      `SELECT
          COUNT(*)::int AS calls,
          COALESCE(SUM(input_tokens), 0)::int AS input_tokens,
          COALESCE(SUM(output_tokens), 0)::int AS output_tokens,
          COALESCE(SUM(total_tokens), 0)::int AS total_tokens,
          COALESCE(SUM(cached_input_tokens), 0)::int AS cached_input_tokens,
          COALESCE(SUM(reasoning_output_tokens), 0)::int AS reasoning_output_tokens,
          COALESCE(SUM(CASE WHEN cost_usd IS NULL AND lower(COALESCE(provider_type, '')) = 'ollama' THEN 0 ELSE cost_usd END), 0)::float8 AS cost_usd,
          COALESCE(SUM(CASE WHEN cost_usd IS NULL AND lower(COALESCE(provider_type, '')) <> 'ollama' THEN 1 ELSE 0 END), 0)::int AS missing_cost_rows,
          MIN(occurred_at) AS first_seen_at,
          MAX(occurred_at) AS last_seen_at
         FROM memda.model_usage_ledger
         ${where}`,
      params,
    );
    return rows[0] || {
      calls: 0,
      input_tokens: 0,
      output_tokens: 0,
      total_tokens: 0,
      cached_input_tokens: 0,
      reasoning_output_tokens: 0,
      cost_usd: 0,
      missing_cost_rows: 0,
    };
  },
  // --- pending_questions ---
  async insertQuestion(pool, [input = {}, forcedId]) {
    const { question_type, question, context, options, priority } = input;
    if (!question_type) throw new Error('Question requires question_type');
    if (!question) throw new Error('Question requires question');
    const id = forcedId != null ? String(forcedId) : require('crypto').randomUUID();
    await pool.query(
      `INSERT INTO memda.pending_questions
         (id, question_type, question, context, options, priority, status, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, 'pending', to_char(now(), 'YYYY-MM-DD HH24:MI:SS'))
       ON CONFLICT (id) DO NOTHING`,
      [id, question_type, question, context || null, options || null, priority || 'normal'],
    );
    return { id }; // matches brain.js insertQuestion's { id } return shape
  },
  async listQuestions(pool, [opts = {}]) {
    const { status, question_type, limit } = opts;
    const conds = [];
    const params = [];
    if (status) { params.push(status); conds.push(`q.status = $${params.length}`); }
    if (question_type) { params.push(question_type); conds.push(`q.question_type = $${params.length}`); }
    let sql = `SELECT ${pendingQuestionSelect('q')} FROM memda.pending_questions q`;
    if (conds.length) sql += ` WHERE ${conds.join(' AND ')}`;
    sql += ' ORDER BY q.created_at DESC';
    if (limit) { params.push(limit); sql += ` LIMIT $${params.length}`; }
    const { rows } = await pool.query(sql, params);
    return rows;
  },
  async answerQuestion(pool, [id, opts = {}]) {
    const { answer, resolution_type, resolution_evidence } = opts;
    if (!answer) throw new Error('Answer is required');
    if (!resolution_type) throw new Error('Resolution type is required');
    const statusMap = { answered: 'answered', inferred: 'inferred', dismissed: 'dismissed', expired: 'expired' };
    const newStatus = statusMap[resolution_type];
    if (!newStatus) throw new Error(`Invalid resolution_type: ${resolution_type}. Must be one of: ${Object.keys(statusMap).join(', ')}`);
    const now = new Date().toISOString(); // brain.js uses ISO text, not datetime('now')
    const result = await pool.query(
      `UPDATE memda.pending_questions
          SET answer = $1, resolution_type = $2, resolution_evidence = $3, status = $4, answered_at = $5
        WHERE id = $6`,
      [answer, resolution_type, resolution_evidence || null, newStatus, now, id],
    );
    if ((result.rowCount || 0) === 0) throw new Error(`Question not found: ${id}`);
    return undefined; // brain.js answerQuestion returns nothing
  },
  // --- people ---
  async insertPerson(pool, [input = {}, forcedId]) {
    if (!input.name) throw new Error('Person requires name');
    const id = forcedId != null ? String(forcedId) : require('crypto').randomUUID();
    await pool.query(
      `INSERT INTO memda.people (id, name, relationship, aliases, identities, trust_level, notes)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (id) DO NOTHING`,
      [id, input.name, input.relationship || null, input.aliases || null,
        input.identities || null, input.trust_level ?? 0.5, input.notes || null],
    );
    return { id }; // brain.js insertPerson returns { id }
  },
  async getPerson(pool, [id]) {
    const { rows } = await pool.query(
      `SELECT ${peopleSelect('p')} FROM memda.people p WHERE p.id = $1`, [id]);
    return rows[0] || null; // brain.js getPerson returns the row or null
  },
  async updatePerson(pool, [id, updates = {}]) {
    if (!updates || typeof updates !== 'object') throw new Error('Updates must be an object');
    const keys = Object.keys(updates);
    if (keys.length === 0) throw new Error('No updates provided');
    const invalid = keys.filter((k) => !PERSON_ALLOWED_FIELDS.includes(k));
    if (invalid.length > 0) throw new Error(`Invalid update fields: ${invalid.join(', ')}`);
    const sets = [];
    const params = [];
    for (const k of keys) { params.push(updates[k]); sets.push(`${k} = $${params.length}`); }
    params.push(id);
    const result = await pool.query(
      `UPDATE memda.people SET ${sets.join(', ')} WHERE id = $${params.length}`, params);
    if ((result.rowCount || 0) === 0) throw new Error(`Person not found: ${id}`);
    return undefined; // brain.js updatePerson returns undefined
  },
  // --- memda.personas (uuid TEXT PK, FK person_id → people) ---
  // insertPersona generates a uuid and returns { id } → forwarded. It stringifies
  // object sharing_rules/boundaries/examples and defaults tone to 'professional',
  // exactly mirroring brain.insertPersona. last_updated is a volatile ISO clock
  // (new Date()), so the fixture projects it out of listPersonas comparisons.
  async insertPersona(pool, [input = {}, forcedId]) {
    if (!input.person_id) throw new Error('Persona requires person_id');
    const id = forcedId != null ? String(forcedId) : require('crypto').randomUUID();
    const now = new Date().toISOString();
    await pool.query(
      `INSERT INTO memda.personas (id, person_id, persona_type, sharing_rules, tone, boundaries, examples, last_updated)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       ON CONFLICT (id) DO NOTHING`,
      [id, input.person_id, input.persona_type || null,
        typeof input.sharing_rules === 'string' ? input.sharing_rules : JSON.stringify(input.sharing_rules || {}),
        input.tone || 'professional',
        typeof input.boundaries === 'string' ? input.boundaries : JSON.stringify(input.boundaries || {}),
        typeof input.examples === 'string' ? input.examples : JSON.stringify(input.examples || []),
        now],
    );
    return { id }; // brain.js insertPersona returns { id }
  },
  async listPersonas(pool) {
    const { rows } = await pool.query(
      `SELECT ${personaSelect('pe')}, p.name AS person_name, p.relationship AS person_relationship
       FROM memda.personas pe
       LEFT JOIN memda.people p ON pe.person_id = p.id
       ORDER BY p.name`);
    return rows; // personas.* + joined person_name/person_relationship, ordered by name
  },
  // --- personas ---
  async getPersonaForPerson(pool, [personId]) {
    const { rows } = await pool.query(
      `SELECT ${personaSelect('p')} FROM memda.personas p WHERE p.person_id = $1`, [personId]);
    return rows[0] || null; // brain.js getPersonaForPerson returns the row or null
  },
  async updatePersona(pool, [id, updates = {}]) {
    if (!updates || typeof updates !== 'object') throw new Error('Updates must be an object');
    const keys = Object.keys(updates);
    if (keys.length === 0) throw new Error('No updates provided');
    const invalid = keys.filter((k) => !PERSONA_UPDATE_COLS.includes(k));
    if (invalid.length > 0) throw new Error(`Invalid update fields: ${invalid.join(', ')}`);
    const sets = [];
    const params = [];
    for (const k of keys) {
      const v = updates[k];
      params.push(typeof v === 'object' && v !== null ? JSON.stringify(v) : v);
      sets.push(`${k} = $${params.length}`);
    }
    sets.push(`last_updated = to_char(now(), 'YYYY-MM-DD HH24:MI:SS')`);
    params.push(id);
    const result = await pool.query(
      `UPDATE memda.personas SET ${sets.join(', ')} WHERE id = $${params.length}`, params);
    if ((result.rowCount || 0) === 0) throw new Error(`Persona not found: ${id}`);
    return undefined; // brain.js updatePersona returns undefined
  },
  // --- prompts ---
  async duplicatePrompt(pool, [id, forcedId]) {
    return withPgTx(pool, async (client) => {
      const cur = await client.query(`SELECT ${promptSelect('p')} FROM ctm.prompts p WHERE p.id = $1`, [id]);
      const existing = cur.rows[0];
      if (!existing) throw new Error('Prompt not found');
      // starred/pinned/sort_order reset to 0 on the top copy, exactly like db.js.
      // lifecycle_status is set explicitly to 'draft' because db.js relies on the
      // SQLite column DEFAULT (which schema-port drops → PG would store NULL).
      const insertCopy = async (title, src, parentId, sortOrder, forced) => {
        const cols = ['title', 'content', 'content_html', 'folder_id', 'context_type', 'tags',
          'is_template', 'template_vars', 'starred', 'pinned', 'sort_order', 'parent_id', 'domain_tags',
          'lifecycle_status'];
        const params = [title, src.content, src.content_html, src.folder_id, src.context_type, src.tags,
          src.is_template, src.template_vars, 0, 0, sortOrder, parentId, src.domain_tags || '[]', 'draft'];
        if (forced != null) { cols.unshift('id'); params.unshift(Number(forced)); }
        const placeholders = params.map((_, i) => `$${i + 1}`).join(', ');
        const { rows } = await client.query(
          `INSERT INTO ctm.prompts (${cols.join(', ')})
           VALUES (${placeholders})
           ON CONFLICT (id) DO UPDATE SET
             title = excluded.title, content = excluded.content, content_html = excluded.content_html,
             folder_id = excluded.folder_id, context_type = excluded.context_type, tags = excluded.tags,
             is_template = excluded.is_template, template_vars = excluded.template_vars,
             starred = excluded.starred, pinned = excluded.pinned, sort_order = excluded.sort_order,
             parent_id = excluded.parent_id, domain_tags = excluded.domain_tags,
             lifecycle_status = excluded.lifecycle_status
           RETURNING id::int AS id`,
          params,
        );
        return rows[0].id;
      };
      const newId = await insertCopy(existing.title + ' (copy)', existing, existing.parent_id || null, 0, forcedId);
      const children = await client.query(
        `SELECT ${promptSelect('p')} FROM ctm.prompts p WHERE p.parent_id = $1 ORDER BY p.sort_order ASC, p.updated_at DESC`,
        [id],
      );
      for (const child of children.rows) {
        await insertCopy(child.title, child, newId, child.sort_order, null);
      }
      return newId;
    });
  },

  // ctm.prompts: recompute domain_tags for every prompt — mirrors db.js autoTagAllPrompts.
  // Returns { updated: N }; classifyPromptDomain mirrors db.js classifyDomain exactly.
  async autoTagAllPrompts(pool) {
    return withPgTx(pool, async (client) => {
      const { rows } = await client.query('SELECT p.id::int AS id, p.title, p.content FROM ctm.prompts p');
      let updated = 0;
      for (const p of rows) {
        const tags = classifyPromptDomain(p.title, p.content);
        await client.query('UPDATE ctm.prompts SET domain_tags = $1 WHERE id = $2', [JSON.stringify(tags), p.id]);
        updated += 1;
      }
      return { updated };
    });
  },
  // --- runtime_tasks ---
  async upsertRuntimeTask(pool, [task = {}]) {
    const taskId = String(task.taskId || task.task_id || '').trim();
    const sessionId = String(task.ctmSessionId || task.ctm_session_id || task.sessionId || '').trim();
    const kind = String(task.kind || 'task').trim() || 'task';
    if (!taskId || !sessionId) return null;
    const now = Date.now();
    const startedAt = Number(task.startedAt || task.started_at || now) || now;
    const updatedAt = Number(task.updatedAt || task.updated_at || now) || now;
    const completedAt = Number(task.completedAt || task.completed_at || 0) || 0;
    const fallbackOrigin = await pgCurrentHostedInstanceId(pool);
    const originInstanceId = pgHostedToken(task.originInstanceId || task.origin_instance_id || fallbackOrigin, fallbackOrigin);
    await pool.query(
      `INSERT INTO ctm.runtime_tasks (
         task_id, ctm_session_id, agent_session_id, origin_instance_id, turn_id, kind, label, status,
         foreground_state, provider, model, tool_name, summary, input_preview,
         output_ref, control_caps, worker_scope, started_at, updated_at,
         completed_at, metadata_json
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21)
       ON CONFLICT (task_id) DO UPDATE SET
         ctm_session_id = excluded.ctm_session_id,
         agent_session_id = excluded.agent_session_id,
         origin_instance_id = CASE
           WHEN COALESCE(ctm.runtime_tasks.origin_instance_id, '') = '' THEN excluded.origin_instance_id
           ELSE ctm.runtime_tasks.origin_instance_id
         END,
         turn_id = excluded.turn_id,
         kind = excluded.kind,
         label = excluded.label,
         status = excluded.status,
         foreground_state = excluded.foreground_state,
         provider = excluded.provider,
         model = excluded.model,
         tool_name = excluded.tool_name,
         summary = excluded.summary,
         input_preview = excluded.input_preview,
         output_ref = excluded.output_ref,
         control_caps = excluded.control_caps,
         worker_scope = excluded.worker_scope,
         started_at = LEAST(ctm.runtime_tasks.started_at, excluded.started_at),
         updated_at = excluded.updated_at,
         completed_at = excluded.completed_at,
         metadata_json = excluded.metadata_json`,
      [
        taskId,
        sessionId,
        String(task.agentSessionId || task.agent_session_id || ''),
        originInstanceId,
        String(task.turnId || task.turn_id || ''),
        kind,
        String(task.label || '').slice(0, 500),
        String(task.status || 'running'),
        String(task.foregroundState || task.foreground_state || 'foreground'),
        String(task.provider || ''),
        String(task.model || ''),
        String(task.toolName || task.tool_name || ''),
        String(task.summary || '').slice(0, 1000),
        String(task.inputPreview || task.input_preview || '').slice(0, 1000),
        String(task.outputRef || task.output_ref || ''),
        runtimeJsonArray(task.controlCaps || task.control_caps),
        String(task.workerScope || task.worker_scope || ''),
        startedAt,
        updatedAt,
        completedAt,
        runtimeJsonObject(task.metadata || task.metadata_json),
      ],
    );
    return HANDLERS.getRuntimeTask(pool, [taskId]);
  },
  async getRuntimeTask(pool, [taskId]) {
    const clean = String(taskId || '').trim();
    if (!clean) return null;
    const { rows } = await pool.query(
      `SELECT ${runtimeTaskSelect()} FROM ctm.runtime_tasks rt WHERE rt.task_id = $1`,
      [clean],
    );
    return parseRuntimeTaskRow(rows[0]);
  },
  // --- runtime_work_items ---
  async enqueueRuntimeWorkItem(pool, [input = {}]) {
    if (!input.kind) throw new Error('enqueueRuntimeWorkItem requires kind');
    const now = Date.now();
    const laneRaw = input.lane === undefined ? 2 : input.lane;
    const priorityRaw = input.priority === undefined ? 5 : input.priority;
    const stateRaw = input.state === undefined ? 'pending' : input.state;
    const maxAttemptsRaw = input.max_attempts === undefined ? 5 : input.max_attempts;
    const payloadRaw = input.payload === undefined ? {} : input.payload;
    const cursorRaw = input.cursor === undefined ? {} : input.cursor;
    const notBeforeRaw = input.not_before === undefined ? null : input.not_before;
    const lane = Math.max(0, Math.trunc(Number(laneRaw) || 0));
    const priority = Math.max(0, Math.trunc(Number(priorityRaw) || 0));
    const state = String(stateRaw || 'pending');
    const maxAttempts = Math.max(1, Math.trunc(Number(maxAttemptsRaw) || 5));
    const notBefore = Number.isFinite(Number(notBeforeRaw)) ? Math.trunc(Number(notBeforeRaw)) : null;
    await pool.query(
      `INSERT INTO memda.runtime_work_items (
         id, kind, lane, priority, state, payload_json, cursor_json,
         attempts, max_attempts, not_before, created_at, updated_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, 0, $8, $9, $10, $11)
       ON CONFLICT (id) DO UPDATE SET
         kind = excluded.kind,
         lane = excluded.lane,
         priority = excluded.priority,
         state = excluded.state,
         payload_json = excluded.payload_json,
         cursor_json = excluded.cursor_json,
         attempts = 0,
         max_attempts = excluded.max_attempts,
         not_before = excluded.not_before,
         lease_owner = NULL,
         lease_expires_at = NULL,
         last_error = NULL,
         completed_at = NULL,
         updated_at = excluded.updated_at`,
      [String(input.id), String(input.kind), lane, priority, state,
        JSON.stringify(payloadRaw || {}), JSON.stringify(cursorRaw || {}),
        maxAttempts, notBefore, now, now],
    );
    const { rows } = await pool.query(
      `SELECT ${runtimeWorkItemSelect()} FROM memda.runtime_work_items w WHERE id = $1`,
      [String(input.id)],
    );
    return runtimeWorkItemPublic(rows[0]); // brain returns getRuntimeWorkItem(id)
  },
  async getRuntimeWorkItem(pool, [id]) {
    const { rows } = await pool.query(
      `SELECT ${runtimeWorkItemSelect()} FROM memda.runtime_work_items w WHERE id = $1`,
      [id],
    );
    return runtimeWorkItemPublic(rows[0]); // row-to-public or null
  },
  async summarizeRuntimeWorkItems(pool) {
    const { rows } = await pool.query(
      `SELECT state, lane::int AS lane, COUNT(*)::int AS count
         FROM memda.runtime_work_items
        GROUP BY state, lane
        ORDER BY state ASC, lane ASC`,
    );
    const by_state = {};
    const by_lane = {};
    for (const row of rows) {
      by_state[row.state] = (by_state[row.state] || 0) + row.count;
      by_lane[row.lane] = (by_lane[row.lane] || 0) + row.count;
    }
    return { total: rows.reduce((sum, row) => sum + row.count, 0), by_state, by_lane, rows };
  },
  // --- session_diagnostics ---
  async addSessionDiagnostic(pool, [input = {}, forcedId]) {
    const cleanSessionId = String(input.sessionId || '').trim();
    if (!cleanSessionId) return null; // matches db.js early return
    const cleanEvent = String(input.event || '').trim() || 'event';
    const payload = sanitizeDiagnosticDetails(input.details || {});
    const cols = ['session_id', 'event', 'details_json'];
    const params = [cleanSessionId, cleanEvent, JSON.stringify(payload)];
    if (forcedId != null) { cols.unshift('id'); params.unshift(Number(forcedId)); }
    const placeholders = params.map((_, i) => `$${i + 1}`);
    cols.push('created_at');
    placeholders.push(`to_char(now(), 'YYYY-MM-DD HH24:MI:SS')`);
    const { rows } = await pool.query(
      `INSERT INTO ctm.session_diagnostics (${cols.join(', ')}) VALUES (${placeholders.join(', ')}) RETURNING id::int AS id`,
      params,
    );
    // Retention: keep the latest 500 per session (mirrors db.js addSessionDiagnostic).
    await pool.query(
      `DELETE FROM ctm.session_diagnostics
        WHERE session_id = $1
          AND id NOT IN (
            SELECT id FROM ctm.session_diagnostics
             WHERE session_id = $1
             ORDER BY id DESC
             LIMIT 500
          )`,
      [cleanSessionId],
    );
    // db.js returns { id, session_id, event, ...payload }.
    return { id: rows[0].id, session_id: cleanSessionId, event: cleanEvent, ...payload };
  },
  // Batch twin of addSessionDiagnostic — the live path (server.js coalesces diagnostics and
  // dispatches flushSessionDiagnostics; addSessionDiagnostic itself is unused). Mirrors db.js
  // flushSessionDiagnostics: insert each entry, then the per-session keep-latest-500 sweep, and
  // returns { inserted, sessionsSwept }. Honors an explicit e.createdAt (db.js passes one) so the
  // shadow row's timestamp matches the SQLite row rather than drifting to the responder's clock.
  async flushSessionDiagnostics(pool, [entries]) {
    const list = Array.isArray(entries) ? entries : [];
    const sessions = new Set();
    let inserted = 0;
    for (const e of list) {
      if (!e) continue;
      const sid = String(e.sessionId || '').trim();
      if (!sid) continue;
      const event = String(e.event || '').trim() || 'event';
      const payload = sanitizeDiagnosticDetails(e.details || {});
      const createdAt = e.createdAt ? String(e.createdAt) : '';
      if (createdAt) {
        await pool.query(
          `INSERT INTO ctm.session_diagnostics (session_id, event, details_json, created_at) VALUES ($1, $2, $3, $4)`,
          [sid, event, JSON.stringify(payload), createdAt],
        );
      } else {
        await pool.query(
          `INSERT INTO ctm.session_diagnostics (session_id, event, details_json, created_at)
             VALUES ($1, $2, $3, to_char(now(), 'YYYY-MM-DD HH24:MI:SS'))`,
          [sid, event, JSON.stringify(payload)],
        );
      }
      inserted += 1;
      sessions.add(sid);
    }
    for (const sid of sessions) {
      await pool.query(
        `DELETE FROM ctm.session_diagnostics
          WHERE session_id = $1
            AND id NOT IN (
              SELECT id FROM ctm.session_diagnostics
               WHERE session_id = $1
               ORDER BY id DESC
               LIMIT 500
            )`,
        [sid],
      );
    }
    return { inserted, sessionsSwept: sessions.size };
  },
  async listSessionDiagnostics(pool, [sessionId, limit = 120]) {
    const cleanSessionId = String(sessionId || '').trim();
    if (!cleanSessionId) return []; // matches db.js early return
    const cap = Math.max(1, Math.min(Number(limit) || 120, 500));
    const { rows } = await pool.query(
      `SELECT ${sessionDiagnosticSelect('s')}
         FROM ctm.session_diagnostics s
        WHERE s.session_id = $1
        ORDER BY s.id DESC
        LIMIT $2`,
      [cleanSessionId, cap],
    );
    // Same JS projection db.js applies: reverse to ascending, drop details_json and
    // spread its parsed contents onto the row.
    return rows.reverse().map((row) => {
      let details = {};
      try { details = JSON.parse(row.details_json || '{}') || {}; } catch { /* expected: JSON.parse of session_diagnostics.details_json — a malformed column yields {} exactly as db.js getSessionDiagnostics does */ }
      return { id: row.id, session_id: row.session_id, event: row.event, created_at: row.created_at, ...details };
    });
  },
  // --- session_surface_preferences ---
  async upsertSessionSurfacePreference(pool, [input = {}]) {
    const clean = (value, max) => String(value || '').trim().slice(0, max);
    const ctmSessionId = clean(input.ctmSessionId || input.ctm_session_id || input.sessionId || input.id, 160);
    if (!ctmSessionId) throw new Error('ctmSessionId is required');
    const surface = clean(input.surface, 20).toLowerCase();
    if (!['web', 'conv', 'cli'].includes(surface)) throw new Error('surface must be one of web, conv, cli');
    const agentType = clean(input.agentType || input.agent_type, 60);
    const source = clean(input.source || 'user', 80) || 'user';
    await pool.query(
      `INSERT INTO ctm.ctm_sessions (id, provider, updated_at)
         VALUES ($1, $2, to_char(now(), 'YYYY-MM-DD HH24:MI:SS'))
       ON CONFLICT (id) DO NOTHING`,
      [ctmSessionId, agentType || 'shell']);
    await pool.query(
      `INSERT INTO ctm.session_surface_preferences
         (ctm_session_id, agent_type, surface, source, created_at, updated_at)
       VALUES ($1, $2, $3, $4,
         to_char(now(), 'YYYY-MM-DD HH24:MI:SS'), to_char(now(), 'YYYY-MM-DD HH24:MI:SS'))
       ON CONFLICT (ctm_session_id) DO UPDATE SET
         agent_type = excluded.agent_type,
         surface = excluded.surface,
         source = excluded.source,
         updated_at = excluded.updated_at`,
      [ctmSessionId, agentType, surface, source]);
    return HANDLERS.getSessionSurfacePreference(pool, [ctmSessionId]);
  },
  async getSessionSurfacePreference(pool, [ctmSessionId]) {
    const id = String(ctmSessionId || '').trim();
    if (!id) return null;
    const { rows } = await pool.query(
      `SELECT ctm_session_id, agent_type, surface, source, created_at, updated_at
         FROM ctm.session_surface_preferences WHERE ctm_session_id = $1`, [id]);
    const row = rows[0];
    if (!row) return null;
    return {
      ctm_session_id: row.ctm_session_id,
      ctmSessionId: row.ctm_session_id,
      agent_type: row.agent_type || '',
      agentType: row.agent_type || '',
      surface: row.surface || '',
      source: row.source || 'user',
      created_at: row.created_at || '',
      updated_at: row.updated_at || '',
    };
  },
  async clearSessionSurfacePreference(pool, [ctmSessionId]) {
    const id = String(ctmSessionId || '').trim();
    if (!id) return 0;
    const res = await pool.query(
      'DELETE FROM ctm.session_surface_preferences WHERE ctm_session_id = $1', [id]);
    return res.rowCount || 0;
  },
  // --- session_model_preferences ---
  async upsertSessionModelPreference(pool, [input = {}]) {
    const item = cleanSessionModelPreferenceInput(input);
    if (!item.ctmSessionId) throw new Error('ctmSessionId is required');
    if (!item.modelId) {
      await HANDLERS.clearSessionModelPreference(pool, [item.ctmSessionId]);
      return null;
    }
    // FK to ctm_sessions was dropped by schema-port; the IGNORE-insert still
    // mirrors db.js so the parent row exists. Defaulted cols were dropped too, so
    // the unset columns land NULL — harmless (ctm_sessions is not read here).
    await pool.query(
      `INSERT INTO ctm.ctm_sessions (id, provider, updated_at)
         VALUES ($1, $2, to_char(now(), 'YYYY-MM-DD HH24:MI:SS'))
       ON CONFLICT (id) DO NOTHING`,
      [item.ctmSessionId, item.agentType || 'memda']);
    // created_at set explicitly (schema-port drops the DEFAULT) and left untouched
    // on conflict, matching SQLite which only refreshes updated_at on re-upsert.
    await pool.query(
      `INSERT INTO ctm.session_model_preferences (
         ctm_session_id, agent_type, provider_type, provider_id, model_id,
         registry_id, scope, source, pinned, reasoning_effort, created_at, updated_at
       )
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,
         to_char(now(), 'YYYY-MM-DD HH24:MI:SS'), to_char(now(), 'YYYY-MM-DD HH24:MI:SS'))
       ON CONFLICT (ctm_session_id) DO UPDATE SET
         agent_type = excluded.agent_type,
         provider_type = excluded.provider_type,
         provider_id = excluded.provider_id,
         model_id = excluded.model_id,
         registry_id = excluded.registry_id,
         scope = excluded.scope,
         source = excluded.source,
         pinned = excluded.pinned,
         reasoning_effort = excluded.reasoning_effort,
         updated_at = excluded.updated_at`,
      [item.ctmSessionId, item.agentType, item.providerType, item.providerId,
        item.modelId, item.registryId, item.scope, item.source, item.pinned, item.reasoningEffort]);
    return HANDLERS.getSessionModelPreference(pool, [item.ctmSessionId]);
  },
  async getSessionModelPreference(pool, [ctmSessionId]) {
    const id = String(ctmSessionId || '').trim();
    if (!id) return null;
    const { rows } = await pool.query(
      `SELECT ctm_session_id, agent_type, provider_type, provider_id, model_id,
              registry_id, scope, source, pinned::int AS pinned, reasoning_effort,
              smart_routing_mode, smart_routing_agent_filter, smart_routing_updated_at,
              created_at, updated_at
         FROM ctm.session_model_preferences WHERE ctm_session_id = $1`, [id]);
    const row = rows[0];
    if (!row) return null;
    // Key order + defaults replicate db.js getSessionModelPreference exactly (the
    // set/exact comparator hashes JSON key order; created_at/updated_at projected
    // out in the fixture as they legitimately differ across engines).
    return {
      ctm_session_id: row.ctm_session_id,
      ctmSessionId: row.ctm_session_id,
      agent_type: row.agent_type || 'memda',
      agentType: row.agent_type || 'memda',
      provider_type: row.provider_type || '',
      providerType: row.provider_type || '',
      provider_id: row.provider_id || '',
      providerId: row.provider_id || '',
      model_id: row.model_id || '',
      modelId: row.model_id || '',
      registry_id: row.registry_id || '',
      registryId: row.registry_id || '',
      scope: row.scope || 'session',
      source: row.source || 'user',
      pinned: row.pinned !== 0,
      reasoning_effort: row.reasoning_effort || null,
      reasoningEffort: row.reasoning_effort || null,
      smart_routing_mode: row.smart_routing_mode || '',
      smartRoutingMode: row.smart_routing_mode || '',
      smart_routing_agent_filter: row.smart_routing_agent_filter || '',
      smartRoutingAgentFilter: row.smart_routing_agent_filter || '',
      smart_routing_updated_at: row.smart_routing_updated_at || '',
      smartRoutingUpdatedAt: row.smart_routing_updated_at || '',
      created_at: row.created_at || '',
      updated_at: row.updated_at || '',
    };
  },
  async clearSessionModelPreference(pool, [ctmSessionId]) {
    const id = String(ctmSessionId || '').trim();
    if (!id) return 0;
    const current = await pool.query(
      `SELECT smart_routing_mode, smart_routing_agent_filter
         FROM ctm.session_model_preferences WHERE ctm_session_id = $1`,
      [id],
    );
    const row = current.rows[0] || null;
    if (row && (row.smart_routing_mode || row.smart_routing_agent_filter)) {
      const res = await pool.query(
        `UPDATE ctm.session_model_preferences
            SET provider_type = '',
                provider_id = '',
                model_id = '',
                registry_id = '',
                pinned = 0,
                updated_at = to_char(now(), 'YYYY-MM-DD HH24:MI:SS')
          WHERE ctm_session_id = $1`,
        [id],
      );
      return res.rowCount || 0;
    }
    const res = await pool.query(
      'DELETE FROM ctm.session_model_preferences WHERE ctm_session_id = $1', [id]);
    return res.rowCount || 0;
  },
  async upsertSessionSmartRoutingPreference(pool, [input = {}]) {
    const item = cleanSessionSmartRoutingPreferenceInput(input);
    if (!item.ctmSessionId) throw new Error('ctmSessionId is required');
    await pool.query(
      `INSERT INTO ctm.ctm_sessions (id, provider, updated_at)
         VALUES ($1, $2, to_char(now(), 'YYYY-MM-DD HH24:MI:SS'))
       ON CONFLICT (id) DO NOTHING`,
      [item.ctmSessionId, item.agentType || 'memda'],
    );
    await pool.query(
      `INSERT INTO ctm.session_model_preferences (
         ctm_session_id, agent_type, smart_routing_mode, smart_routing_agent_filter,
         smart_routing_updated_at, provider_type, provider_id, model_id, registry_id,
         scope, source, pinned, created_at, updated_at
       )
       VALUES ($1, $2, $3, $4,
         to_char(now(), 'YYYY-MM-DD HH24:MI:SS'),
         '', '', '', '', 'session', 'user', 1,
         to_char(now(), 'YYYY-MM-DD HH24:MI:SS'),
         to_char(now(), 'YYYY-MM-DD HH24:MI:SS'))
       ON CONFLICT (ctm_session_id) DO UPDATE SET
         agent_type = COALESCE(NULLIF(excluded.agent_type, ''), session_model_preferences.agent_type),
         smart_routing_mode = excluded.smart_routing_mode,
         smart_routing_agent_filter = excluded.smart_routing_agent_filter,
         smart_routing_updated_at = excluded.smart_routing_updated_at,
         updated_at = excluded.updated_at`,
      [item.ctmSessionId, item.agentType, item.mode, item.agentFilter],
    );
    return HANDLERS.getSessionModelPreference(pool, [item.ctmSessionId]);
  },
  async upsertSmartRoutingSummary(pool, [input = {}]) {
    const item = cleanSmartRoutingSummaryInput(input);
    if (!item.ctmSessionId) throw new Error('ctmSessionId is required');
    await pool.query(
      `INSERT INTO ctm.ctm_sessions (id, provider, updated_at)
         VALUES ($1, $2, to_char(now(), 'YYYY-MM-DD HH24:MI:SS'))
       ON CONFLICT (id) DO NOTHING`,
      [item.ctmSessionId, item.agentType || 'memda'],
    );
    await pool.query(
      `INSERT INTO ctm.smart_routing_summaries (
         ctm_session_id, agent_type, summary, latest_prompt, latest_outcome,
         routing_text, source, input_fingerprint, message_count, last_message_at,
         updated_at, llm_refreshed_at, error
       )
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
       ON CONFLICT (ctm_session_id) DO UPDATE SET
         agent_type = excluded.agent_type,
         summary = excluded.summary,
         latest_prompt = excluded.latest_prompt,
         latest_outcome = excluded.latest_outcome,
         routing_text = excluded.routing_text,
         source = excluded.source,
         input_fingerprint = excluded.input_fingerprint,
         message_count = excluded.message_count,
         last_message_at = excluded.last_message_at,
         updated_at = excluded.updated_at,
         llm_refreshed_at = CASE
           WHEN excluded.llm_refreshed_at > 0 THEN excluded.llm_refreshed_at
           ELSE smart_routing_summaries.llm_refreshed_at
         END,
         error = excluded.error`,
      [
        item.ctmSessionId, item.agentType, item.summary, item.latestPrompt, item.latestOutcome,
        item.routingText, item.source, item.inputFingerprint, item.messageCount,
        item.lastMessageAt, item.updatedAt, item.llmRefreshedAt, item.error,
      ],
    );
    return HANDLERS.getSmartRoutingSummary(pool, [item.ctmSessionId]);
  },
  async getSmartRoutingSummary(pool, [ctmSessionId]) {
    const id = String(ctmSessionId || '').trim();
    if (!id) return null;
    const { rows } = await pool.query(
      `SELECT ${smartRoutingSummarySelect('s')}
         FROM ctm.smart_routing_summaries s
        WHERE s.ctm_session_id = $1`,
      [id],
    );
    return smartRoutingSummaryRow(rows[0]);
  },
  async listSmartRoutingSummaries(pool, [sessionIds = []]) {
    const ids = Array.isArray(sessionIds)
      ? Array.from(new Set(sessionIds.map((v) => String(v || '').trim()).filter(Boolean)))
      : [];
    if (!ids.length) return {};
    const { rows } = await pool.query(
      `SELECT ${smartRoutingSummarySelect('s')}
         FROM ctm.smart_routing_summaries s
        WHERE s.ctm_session_id = ANY($1)`,
      [ids],
    );
    const out = {};
    for (const row of rows) out[row.ctm_session_id] = smartRoutingSummaryRow(row);
    return out;
  },
  async getSmartRoutingSummaryRefreshInput(pool, [ctmSessionId, opts = {}]) {
    const id = String(ctmSessionId || '').trim();
    if (!id) return { sessionId: id, messages: [], messageCount: 0, fingerprint: '0:', lastMessageAt: '' };
    const limit = Math.max(1, Math.min(100, Number((opts && opts.limit) || 24) || 24));
    const statsResult = await pool.query(
      `SELECT COUNT(*)::int AS n, COALESCE(MAX(message_index), 0) AS max_idx
         FROM ctm.session_message_rows
        WHERE ctm_session_id = $1`,
      [id],
    );
    const rowsResult = await pool.query(
      `SELECT message_index, role, text, "timestamp", meta, event_hash, source_seq
         FROM ctm.session_message_rows
        WHERE ctm_session_id = $1
        ORDER BY message_index DESC
        LIMIT $2`,
      [id, limit],
    );
    const rowsDesc = rowsResult.rows || [];
    const messages = rowsDesc.slice().reverse().map((row) => ({
      message_index: Number(row.message_index || 0) || 0,
      messageIndex: Number(row.message_index || 0) || 0,
      role: row.role || '',
      text: row.text || '',
      timestamp: row.timestamp || '',
      meta: row.meta || '',
      event_hash: row.event_hash || '',
      eventHash: row.event_hash || '',
      source_seq: Number(row.source_seq || 0) || 0,
      sourceSeq: Number(row.source_seq || 0) || 0,
    }));
    const stats = statsResult.rows[0] || {};
    const last = rowsDesc[0] || {};
    return {
      sessionId: id,
      messages,
      messageCount: Number(stats.n || 0) || 0,
      fingerprint: `${Number(stats.max_idx || 0) || 0}:${last.event_hash || last.source_seq || ''}`,
      lastMessageAt: last.timestamp || '',
    };
  },
// @a4-epilogue-begin
}), {
  keys: [
    'updateSessionTokens', 'getSessionTokens', 'insertBenchmarkResult', 'getBenchmarkResults',
    'insertModelEvaluation', 'getModelScorecard', 'getModelScorecardForTask', 'getModelScorecardsBatch',
    'getModelEvaluationTimeline', 'listModelRoutingPolicyRoutes', 'hasModelRoutingPolicyRoutes',
    'replaceModelRoutingPolicyRoutes', 'recordModelUsage', 'getModelUsageLedgerEntry', 'totalModelUsage',
    'insertQuestion', 'listQuestions', 'answerQuestion', 'insertPerson', 'getPerson', 'updatePerson',
    'insertPersona', 'listPersonas', 'getPersonaForPerson', 'updatePersona', 'duplicatePrompt',
    'autoTagAllPrompts', 'upsertRuntimeTask', 'getRuntimeTask', 'enqueueRuntimeWorkItem', 'getRuntimeWorkItem',
    'summarizeRuntimeWorkItems', 'addSessionDiagnostic', 'flushSessionDiagnostics', 'listSessionDiagnostics',
    'upsertSessionSurfacePreference', 'getSessionSurfacePreference', 'clearSessionSurfacePreference',
    'upsertSessionModelPreference', 'getSessionModelPreference', 'clearSessionModelPreference',
    'upsertSessionSmartRoutingPreference', 'upsertSmartRoutingSummary', 'getSmartRoutingSummary',
    'listSmartRoutingSummaries', 'getSmartRoutingSummaryRefreshInput',
  ],
});
}; // @a4-epilogue-end

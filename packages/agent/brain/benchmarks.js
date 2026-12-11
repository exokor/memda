'use strict';

const crypto = require('crypto');
const { inferProviderFromModel, normalizeEvalProvider } = require('./provider-normalizer');
const { capabilitiesForOllamaModel } = require('../llm/ollama');
const { supportedModelIdsForProvider } = require('../llm/supported-models');
const { canonicalModelId } = require('../llm/model-catalog');

// Extracted from brain.js (slice 3).
// Benchmark Evaluations domain (incl. the model-registry-hygiene backfill/sweep
// helpers migrations.js's ladder calls). Byte-identical bodies to the original
// brain.js copy; getDb is injected via createBenchmarksModule(deps) -- no second
// db singleton.
function createBenchmarksModule({ getDb }) {
// -- Benchmark Evaluations --

function _benchmarkHash(value) {
  return crypto.createHash('sha256').update(String(value ?? '')).digest('hex');
}

function _safeJsonString(value) {
  if (value == null) return null;
  if (typeof value === 'string') return value;
  try { return JSON.stringify(value); } catch { return null; }
}

function _normalizeBenchmarkManifestJson(raw, { provider, model } = {}) {
  if (!raw) return raw || null;
  try {
    const manifest = typeof raw === 'string' ? JSON.parse(raw) : raw;
    if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) return raw;
    if ((!manifest.provider || manifest.provider === 'default') && provider && provider !== 'default') {
      manifest.provider = provider;
    }
    if (!manifest.model && model) manifest.model = model;
    if ((!manifest.modelSnapshot || manifest.modelSnapshot === 'default') && model) {
      manifest.modelSnapshot = model;
    }
    return JSON.stringify(manifest);
  } catch {
    return raw;
  }
}

function _benchmarkManifestProvider(raw) {
  if (!raw) return null;
  try {
    const manifest = typeof raw === 'string' ? JSON.parse(raw) : raw;
    if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) return null;
    return typeof manifest.provider === 'string' ? manifest.provider.trim() : null;
  } catch {
    return null;
  }
}

function backfillDefaultBenchmarkProvidersForDb(d, { dryRun = false } = {}) {
  const candidates = d.prepare(`
    SELECT id, provider, model, eval_manifest_json
    FROM eval_benchmark_runs
    WHERE provider = 'default'
  `).all();
  const updates = [];
  for (const row of candidates) {
    const inferred = inferProviderFromModel(row.model);
    if (!inferred) continue;
    const manifestProvider = _benchmarkManifestProvider(row.eval_manifest_json);
    if (manifestProvider && manifestProvider !== 'default' && manifestProvider !== inferred) continue;
    updates.push({
      id: row.id,
      provider: inferred,
      evalManifestJson: _normalizeBenchmarkManifestJson(row.eval_manifest_json, {
        provider: inferred,
        model: row.model,
      }),
    });
  }
  const byProvider = {};
  for (const row of updates) byProvider[row.provider] = (byProvider[row.provider] || 0) + 1;
  if (dryRun) {
    return {
      matched: candidates.length,
      safe_to_update: updates.length,
      updated: 0,
      by_provider: byProvider,
      dry_run: true,
    };
  }
  if (!updates.length) {
    return {
      matched: candidates.length,
      safe_to_update: 0,
      updated: 0,
      by_provider: byProvider,
      dry_run: false,
    };
  }
  const update = d.prepare(`
    UPDATE eval_benchmark_runs
    SET provider = ?, eval_manifest_json = ?
    WHERE id = ? AND provider = 'default'
  `);
  const txn = d.transaction((rows) => {
    let updated = 0;
    for (const row of rows) {
      updated += update.run(row.provider, row.evalManifestJson, row.id).changes || 0;
    }
    return updated;
  });
  return {
    matched: candidates.length,
    safe_to_update: updates.length,
    updated: txn(updates),
    by_provider: byProvider,
    dry_run: false,
  };
}

function _parseCapabilitySet(raw) {
  const out = new Set();
  if (Array.isArray(raw)) {
    for (const cap of raw) if (cap) out.add(String(cap).toLowerCase());
    return out;
  }
  if (raw && typeof raw === 'object') {
    for (const [key, value] of Object.entries(raw)) if (value) out.add(String(key).toLowerCase());
    return out;
  }
  if (typeof raw !== 'string') return out;
  try {
    return _parseCapabilitySet(JSON.parse(raw));
  } catch {
    for (const cap of raw.split(/[,\s]+/)) if (cap) out.add(cap.toLowerCase());
    return out;
  }
}

function _isEmbeddingModelName(model) {
  return /(?:^|[-_:])(embed|embedding)(?:$|[-_:])/i.test(String(model || ''));
}

function backfillOllamaCodingModelCapabilitiesForDb(d, { dryRun = false } = {}) {
  const rows = d.prepare(`
    SELECT mr.id, mr.model_id, mr.capabilities
    FROM model_registry mr
    JOIN model_providers mp ON mr.provider_id = mp.id
    WHERE mp.type = 'ollama'
  `).all();
  const updates = [];
  for (const row of rows) {
    if (_isEmbeddingModelName(row.model_id)) continue;
    const caps = _parseCapabilitySet(row.capabilities);
    for (const cap of capabilitiesForOllamaModel(row.model_id)) caps.add(cap);
    const next = JSON.stringify(Array.from(caps).sort());
    if (next !== row.capabilities) updates.push({ id: row.id, capabilities: next });
  }
  if (dryRun) return { matched: rows.length, safe_to_update: updates.length, updated: 0, dry_run: true };
  if (!updates.length) return { matched: rows.length, safe_to_update: 0, updated: 0, dry_run: false };
  const update = d.prepare('UPDATE model_registry SET capabilities = ? WHERE id = ?');
  const txn = d.transaction((items) => {
    let updated = 0;
    for (const item of items) updated += update.run(item.capabilities, item.id).changes || 0;
    return updated;
  });
  return { matched: rows.length, safe_to_update: updates.length, updated: txn(updates), dry_run: false };
}

function pruneUnsupportedCloudModelRegistryRowsForDb(d, { dryRun = false } = {}) {
  const cloudTypes = ['anthropic', 'openai', 'google', 'deepseek', 'moonshot', 'zai'];
  const allowedByType = new Map(cloudTypes.map((type) => [type, supportedModelIdsForProvider(type)]));
  const rows = d.prepare(`
    SELECT mr.id, mr.model_id, mp.type AS provider_type
    FROM model_registry mr
    JOIN model_providers mp ON mr.provider_id = mp.id
    WHERE mp.type IN ('anthropic', 'openai', 'google', 'deepseek', 'moonshot', 'zai')
      AND COALESCE(mr.is_fine_tuned, 0) = 0
      AND COALESCE(mr.source, 'catalog') IN ('catalog', 'builtin')
  `).all();
  const stale = rows.filter((row) => {
    const allowed = allowedByType.get(row.provider_type);
    return allowed && !allowed.has(row.model_id);
  });
  if (dryRun) return { matched: rows.length, deleted: 0, stale: stale.length, dry_run: true };
  if (!stale.length) return { matched: rows.length, deleted: 0, stale: 0, dry_run: false };
  const clearDefaults = d.prepare('UPDATE model_defaults SET model_registry_id = NULL WHERE model_registry_id = ?');
  const del = d.prepare('DELETE FROM model_registry WHERE id = ?');
  const txn = d.transaction((items) => {
    let deleted = 0;
    for (const item of items) {
      clearDefaults.run(item.id);
      deleted += del.run(item.id).changes || 0;
    }
    return deleted;
  });
  return { matched: rows.length, deleted: txn(stale), stale: stale.length, dry_run: false };
}

// Alias-suffix pattern the retired pricing-sync bundled skill (replaced
// by model-facts-sync, which never writes route rows) used to leave behind
// when a provider's catalog import wrote the un-canonicalized model_id
// verbatim (e.g. `claude-opus-5@default`) alongside an already-registered
// canonical row for the same model.
const MODEL_REGISTRY_ALIAS_SUFFIX_RE = /@(default|latest)$/i;

/**
 * Repair corrupt model_registry rows: delete alias-suffixed rows that have
 * a canonical sibling (so the alias-suffixed row can never be picked and
 * routed to a dead wire path), and backfill NULL/blank source/
 * verification_status metadata. Idempotent — safe to call from the one-shot
 * migration (56) and from any future repair caller alike; single source of
 * truth for both.
 *
 * Deletion rules:
 *  - A row whose model_id ends in `@default`/`@latest` is deleted if ANY
 *    other enabled row (any provider) canonicalizes (via canonicalModelId)
 *    to the same id — that other row is the live route; the alias-suffixed
 *    one is dead weight that only exists to be wrongly picked.
 *  - A bare-id row (no alias suffix) is deleted only if the SAME provider
 *    also has an enabled row for the same canonical id written in the
 *    dominant `@<catalog-slug>/...` form (any catalog namespace, e.g.
 *    `@anthropic/...`, `@bedrock/...`, `@vertex/...` — the slug itself
 *    doesn't matter, only that it's a same-provider duplicate) — i.e. a
 *    true duplicate within one provider, not merely a same-named model
 *    hosted elsewhere. The same-provider constraint is what makes this
 *    deletion safe; the slug prefix is just how the dominant form is
 *    written. This is deliberately narrower than the alias-suffix rule so
 *    a bare id with no duplicate is never treated as disposable (it may be
 *    the only route to that model).
 */
function sweepModelRegistryAnomalies(db = getDb()) {
  const d = db;
  const rows = d.prepare(`
    SELECT mr.id, mr.model_id, mr.provider_id, mr.enabled, mp.type AS provider_type
    FROM model_registry mr
    JOIN model_providers mp ON mr.provider_id = mp.id
  `).all();
  const withCanonical = rows.map((row) => ({
    ...row,
    canonical: canonicalModelId(row.model_id, row.provider_type),
  }));

  const deleted = [];
  for (const row of withCanonical) {
    const aliasSuffixed = MODEL_REGISTRY_ALIAS_SUFFIX_RE.test(row.model_id);
    const hasCanonicalSibling = withCanonical.some((other) => {
      if (other.id === row.id || Number(other.enabled) !== 1) return false;
      if (other.canonical !== row.canonical) return false;
      if (aliasSuffixed) return true; // any provider, any form
      return other.provider_id === row.provider_id && /^@[^/]+\//.test(other.model_id);
    });
    if (hasCanonicalSibling) deleted.push(row.id);
  }

  if (deleted.length) {
    const clearDefaults = d.prepare('UPDATE model_defaults SET model_registry_id = NULL WHERE model_registry_id = ?');
    const del = d.prepare('DELETE FROM model_registry WHERE id = ?');
    const txn = d.transaction((ids) => {
      for (const id of ids) {
        clearDefaults.run(id);
        del.run(id);
      }
    });
    txn(deleted);
  }

  // Repair remaining rows with NULL/blank metadata. Count distinct rows
  // touched (not per-column update count) so repeated calls on an
  // already-clean table report 0.
  const needsRepair = d.prepare(`
    SELECT id FROM model_registry
    WHERE (source IS NULL OR source = '') OR (verification_status IS NULL OR verification_status = '')
  `).all();
  if (needsRepair.length) {
    d.prepare("UPDATE model_registry SET source = 'catalog' WHERE source IS NULL OR source = ''").run();
    d.prepare("UPDATE model_registry SET verification_status = 'verified' WHERE verification_status IS NULL OR verification_status = ''").run();
  }

  return { deleted, repaired: needsRepair.length };
}

function backfillDefaultBenchmarkProviders(options = {}) {
  return backfillDefaultBenchmarkProvidersForDb(getDb(), options);
}

function _inferBenchmarkTrust(entry = {}) {
  if (entry.trusted !== undefined) return entry.trusted ? 1 : 0;
  if (entry.error) return 0;
  if (entry.compositeScore == null && entry.composite_score == null) return 0;
  const method = String(entry.scoringMethod || entry.scoring_method || '').toLowerCase();
  if (
    method.includes('judge') ||
    method.includes('executable') ||
    method.includes('official') ||
    method.includes('agent-rubric') ||
    method.includes('tests')
  ) return 1;
  return 0;
}

function _normalizeBenchmarkResult(entry = {}) {
  const runId = entry.runId || entry.run_id || 'manual';
  const suite = entry.suite || 'unknown';
  const benchmarkId = entry.promptId || entry.benchmark_id || entry.sampleId || entry.sample_id || 'unknown';
  const prompt = entry.prompt || '';
  const model = typeof entry.model === 'string' ? entry.model.trim() : entry.model;
  const provider = normalizeEvalProvider(entry.provider, model);
  const sampleId = entry.sampleId || entry.sample_id || benchmarkId;
  const datasetVersion = entry.datasetVersion || entry.dataset_version || `${suite}:local-v1`;
  const datasetHash = entry.datasetHash || entry.dataset_hash || _benchmarkHash(JSON.stringify({
    suite,
    datasetVersion,
    sampleId,
    prompt,
  }));
  const scoringMethod = entry.scoringMethod || entry.scoring_method || null;
  const scorerVersion = entry.scorerVersion || entry.scorer_version || 'memda-eval-v1-legacy';
  const evaluatorVersion = entry.evaluatorVersion || entry.evaluator_version || 'memda-evaluator-v1';
  const runConfigJson = entry.runConfigJson || entry.run_config_json || _safeJsonString(entry.runConfig);
  const suppliedManifestJson = entry.evalManifestJson || entry.eval_manifest_json || null;
  const evalManifestJson = suppliedManifestJson
    ? _normalizeBenchmarkManifestJson(suppliedManifestJson, { provider, model })
    : _safeJsonString({
      runId,
      suite,
      datasetVersion,
      datasetHash,
      sampleId,
      promptHash: entry.promptHash || entry.prompt_hash || _benchmarkHash(prompt),
      provider,
      model: model || null,
      modelSnapshot: entry.modelSnapshot || entry.model_snapshot || model || null,
      scorerVersion,
      evaluatorVersion,
      scoringMethod,
      repoSha: entry.repoSha || entry.repo_sha || null,
      runConfig: runConfigJson ? (() => { try { return JSON.parse(runConfigJson); } catch { return null; } })() : null,
      artifactPath: entry.artifactPath || entry.artifact_path || null,
      trusted: !!_inferBenchmarkTrust(entry),
    });

  return {
    ...entry,
    provider,
    model,
    runId,
    suite,
    promptId: benchmarkId,
    prompt,
    sampleId,
    datasetVersion,
    datasetHash,
    promptHash: entry.promptHash || entry.prompt_hash || _benchmarkHash(prompt),
    systemPromptHash: entry.systemPromptHash || entry.system_prompt_hash || null,
    repoSha: entry.repoSha || entry.repo_sha || null,
    scorerVersion,
    evaluatorVersion,
    scoringMethod,
    runConfigJson,
    evalManifestJson,
    artifactPath: entry.artifactPath || entry.artifact_path || null,
    modelSnapshot: entry.modelSnapshot || entry.model_snapshot || model || null,
    temperature: entry.temperature ?? null,
    seed: entry.seed == null ? null : String(entry.seed),
    trusted: _inferBenchmarkTrust(entry),
    harnessId: entry.harnessId || entry.harness_id || null,
    harnessConfigHash: entry.harnessConfigHash || entry.harness_config_hash || null,
    harnessConfigJson: entry.harnessConfigJson || entry.harness_config_json || null,
    trialIndex: entry.trialIndex ?? entry.trial_index ?? 0,
    providerCalls: entry.providerCalls ?? entry.provider_calls ?? null,
    verdictDiffAgreement: entry.verdictDiffAgreement || entry.verdict_diff_agreement || null,
  };
}

function isInvalidBenchmarkResult(entry = {}) {
  const provider = typeof entry.provider === 'string' ? entry.provider.trim() : entry.provider;
  const model = typeof entry.model === 'string' ? entry.model.trim() : entry.model;
  const harnessId = typeof entry.harnessId === 'string' ? entry.harnessId.trim() : entry.harnessId;
  if (!provider || !model || provider === 'unknown' || model === 'unknown') return true;
  if (!harnessId || harnessId === 'unknown') return true;
  return false;
}

function insertBenchmarkResult(entry) {
  const normalized = _normalizeBenchmarkResult(entry);
  if (isInvalidBenchmarkResult(normalized)) return null;

  const id = normalized.id || crypto.randomUUID();
  getDb().prepare(`
    INSERT OR REPLACE INTO eval_benchmark_runs
    (id, run_id, suite, benchmark_id, provider, model, prompt, response, trait_score, judge_score, composite_score, latency_ms, cost_estimate, error,
     cost_dollars, tests_before, tests_after, total_tests, dimensions_json, model_metadata_json, input_tokens, output_tokens, gen_tok_per_sec,
     sample_id, dataset_version, dataset_hash, prompt_hash, system_prompt_hash, repo_sha, scorer_version, evaluator_version, scoring_method,
     run_config_json, eval_manifest_json, artifact_path, model_snapshot, temperature, seed, trusted,
     harness_id, harness_config_hash, harness_config_json, trial_index, provider_calls, verdict_diff_agreement)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id, normalized.runId, normalized.suite, normalized.promptId,
    normalized.provider, normalized.model, normalized.prompt,
    normalized.response || null, normalized.traitScore ?? null, normalized.judgeScore ?? null,
    normalized.compositeScore ?? null, normalized.latencyMs || null, normalized.costEstimate || null,
    normalized.error || null,
    normalized.costDollars ?? null, normalized.testsBefore ?? null, normalized.testsAfter ?? null,
    normalized.totalTests ?? null, normalized.dimensionsJson || null, normalized.modelMetadataJson || null,
    normalized.inputTokens ?? null, normalized.outputTokens ?? null, normalized.genTokPerSec ?? null,
    normalized.sampleId || null, normalized.datasetVersion || null, normalized.datasetHash || null,
    normalized.promptHash || null, normalized.systemPromptHash || null, normalized.repoSha || null,
    normalized.scorerVersion || null, normalized.evaluatorVersion || null, normalized.scoringMethod || null,
    normalized.runConfigJson || null, normalized.evalManifestJson || null, normalized.artifactPath || null,
    normalized.modelSnapshot || null, normalized.temperature ?? null, normalized.seed ?? null, normalized.trusted ? 1 : 0,
    normalized.harnessId || null, normalized.harnessConfigHash || null, normalized.harnessConfigJson || null,
    normalized.trialIndex ?? 0, normalized.providerCalls ?? null, normalized.verdictDiffAgreement || null
  );
  return id;
}

function purgeInvalidBenchmarkResults({ dryRun = false } = {}) {
  const where = `
    model IS NULL OR trim(model) = '' OR model = 'unknown'
    OR provider IS NULL OR trim(provider) = '' OR provider = 'unknown'
  `;
  const matched = getDb().prepare(`SELECT COUNT(*) AS count FROM eval_benchmark_runs WHERE ${where}`).get();
  if (dryRun) return { matched: Number(matched?.count) || 0, deleted: 0, dryRun: true };
  const result = getDb().prepare(`DELETE FROM eval_benchmark_runs WHERE ${where}`).run();
  return { matched: Number(matched?.count) || 0, deleted: result.changes || 0, dryRun: false };
}

function getBenchmarkResults({ suite, days, run_id, limit, view } = {}) {
  const meta = view === 'meta';
  const columns = meta
    ? `id, run_id, suite, benchmark_id, provider, model, trait_score, judge_score,
      composite_score, latency_ms, cost_estimate, error, cost_dollars, tests_before,
      tests_after, total_tests, dimensions_json, model_metadata_json, input_tokens,
      output_tokens, gen_tok_per_sec, sample_id, dataset_version, dataset_hash,
      prompt_hash, system_prompt_hash, repo_sha, scorer_version, evaluator_version,
      scoring_method, artifact_path, model_snapshot, temperature, seed, trusted, created_at`
    : '*';
  let sql = `SELECT ${columns} FROM eval_benchmark_runs WHERE 1=1`;
  const params = [];
  if (suite) { sql += ' AND suite = ?'; params.push(suite); }
  if (run_id) { sql += ' AND run_id = ?'; params.push(run_id); }
  if (days) { sql += " AND created_at >= datetime('now', ?)"; params.push(`-${days} days`); }
  sql += ' ORDER BY created_at DESC';
  if (meta) {
    const boundedLimit = Math.min(Math.max(Number(limit) || 500, 1), 1000);
    sql += ' LIMIT ?';
    params.push(boundedLimit + 1);
    const rows = getDb().prepare(sql).all(...params);
    if (rows.length <= boundedLimit) return rows;
    const data = rows.slice(0, boundedLimit);
    if (data[0]) data[0] = { ...data[0], truncated: true, collection_truncated: true };
    return data;
  }
  return getDb().prepare(sql).all(...params);
}

function getBenchmarkLeaderboard({ suite, days } = {}) {
  let where = "model != 'unknown' AND provider != 'unknown'";
  const params = [];
  if (suite) { where += ' AND suite = ?'; params.push(suite); }
  if (days) { where += " AND created_at >= datetime('now', ?)"; params.push(`-${days} days`); }
  return getDb().prepare(`
    SELECT provider, model,
      AVG(CASE WHEN error IS NULL THEN composite_score END) AS avg_score,
      AVG(composite_score) AS avg_score_all,
      AVG(CASE WHEN error IS NULL AND trusted = 1 THEN composite_score END) AS trusted_avg_score,
      COUNT(*) AS total_evals,
      SUM(CASE WHEN error IS NULL THEN 1 ELSE 0 END) AS successful_evals,
      SUM(CASE WHEN error IS NOT NULL THEN 1 ELSE 0 END) AS errors,
      SUM(CASE WHEN error IS NULL AND trusted = 1 THEN 1 ELSE 0 END) AS trusted_evals,
      COUNT(DISTINCT COALESCE(sample_id, benchmark_id)) AS sample_count,
      AVG(CASE WHEN error IS NULL THEN latency_ms END) AS avg_latency_ms,
      SUM(COALESCE(cost_dollars, cost_estimate, 0)) AS total_cost,
      GROUP_CONCAT(DISTINCT dataset_version) AS dataset_versions,
      GROUP_CONCAT(DISTINCT scorer_version) AS scorer_versions,
      MAX(created_at) AS last_eval_at
    FROM eval_benchmark_runs
    WHERE ${where}
    GROUP BY provider, model
    ORDER BY COALESCE(trusted_avg_score, avg_score, 0) DESC, trusted_evals DESC, successful_evals DESC
  `).all(...params);
}

/**
 * Leaderboard with per-dimension and category breakdowns.
 * Category aggregates:
 *   codeGen   = avg(correctness, codeQuality, diffAccuracy, partialProgress)
 *   toolUse   = avg(toolEfficiency, contextManagement, errorHandling)
 *   planning  = avg(planQuality, turnEconomy, iterativeRefinement)
 *   efficiency = costEfficiency (single dimension)
 */
function getBenchmarkLeaderboardWithDimensions({ suite, days } = {}) {
  const MIN_TRUSTED_EVALS = 10;
  let where = "model != 'unknown' AND provider != 'unknown'";
  const params = [];
  if (suite) { where += ' AND suite = ?'; params.push(suite); }
  if (days) { where += " AND created_at >= datetime('now', ?)"; params.push(`-${days} days`); }

  const rows = getDb().prepare(`
    SELECT provider, model, composite_score, dimensions_json,
      latency_ms, cost_estimate, cost_dollars, error, created_at,
      input_tokens, output_tokens, gen_tok_per_sec,
      benchmark_id, sample_id, dataset_version, scorer_version, evaluator_version,
      scoring_method, repo_sha, model_snapshot, trusted, artifact_path
    FROM eval_benchmark_runs
    WHERE ${where}
    ORDER BY created_at DESC
    LIMIT 5001
  `).all(...params);
  const scanTruncated = rows.length > 5000;
  if (scanTruncated) rows.length = 5000;

  // Group by provider/model
  const groups = {};
  for (const row of rows) {
    const key = `${row.provider}||${row.model}`;
    if (!groups[key]) {
      groups[key] = { provider: row.provider, model: row.model, rows: [] };
    }
    groups[key].rows.push(row);
  }

  const dimNames = [
    'correctness', 'codeQuality', 'diffAccuracy', 'partialProgress',
    'toolEfficiency', 'contextManagement', 'errorHandling',
    'planQuality', 'turnEconomy', 'iterativeRefinement',
    'costEfficiency',
  ];

  function finiteScores(rowsForStats) {
    return rowsForStats
      .map(r => Number(r.composite_score))
      .filter(n => Number.isFinite(n));
  }

  function meanAndCi(scores) {
    if (!scores.length) return { mean: 0, low: null, high: null, stdev: null };
    const mean = scores.reduce((s, n) => s + n, 0) / scores.length;
    if (scores.length < 2) return { mean, low: mean, high: mean, stdev: 0 };
    const variance = scores.reduce((s, n) => s + Math.pow(n - mean, 2), 0) / (scores.length - 1);
    const stdev = Math.sqrt(variance);
    const margin = 1.96 * (stdev / Math.sqrt(scores.length));
    return {
      mean,
      low: Math.max(0, mean - margin),
      high: Math.min(1, mean + margin),
      stdev,
    };
  }

  function uniq(values) {
    return [...new Set(values.filter(Boolean))];
  }

  const results = [];
  for (const g of Object.values(groups)) {
    const n = g.rows.length;
    const successRows = g.rows.filter(r => !r.error);
    const trustedRows = successRows.filter(r => Number(r.trusted) === 1);
    const qualityRows = successRows;
    const scoreStats = meanAndCi(finiteScores(qualityRows));
    const trustedStats = meanAndCi(finiteScores(trustedRows));
    const avgComposite = scoreStats.mean;
    const avgCompositeAll = g.rows.reduce((s, r) => s + (r.composite_score || 0), 0) / n;
    const errors = g.rows.filter(r => r.error).length;
    const avgLatency = qualityRows.length > 0
      ? qualityRows.reduce((s, r) => s + (r.latency_ms || 0), 0) / qualityRows.length
      : null;
    const totalCost = g.rows.reduce((s, r) => s + (r.cost_dollars ?? r.cost_estimate ?? 0), 0);

    // Token throughput: prefer gen_tok_per_sec (actual generation speed from Ollama native API)
    // over computed output_tokens / total_latency which includes prefill + agent overhead
    const tokenRows = qualityRows.filter(r => r.output_tokens != null);
    const avgInputTokens = tokenRows.length > 0 ? tokenRows.reduce((s, r) => s + (r.input_tokens || 0), 0) / tokenRows.length : null;
    const avgOutputTokens = tokenRows.length > 0 ? tokenRows.reduce((s, r) => s + r.output_tokens, 0) / tokenRows.length : null;

    // Use provider-reported generation speed when available (excludes prefill + overhead)
    const genTokRows = qualityRows.filter(r => r.gen_tok_per_sec > 0);
    const avgGenTokPerSec = genTokRows.length > 0
      ? genTokRows.reduce((s, r) => s + r.gen_tok_per_sec, 0) / genTokRows.length
      : null;

    // Fallback: computed from total latency (includes prefill, HTTP overhead, agent loop time)
    const tokenLatency = tokenRows.length > 0 ? tokenRows.reduce((s, r) => s + (r.latency_ms || 0), 0) / tokenRows.length : 0;
    const computedTokPerSec = (avgOutputTokens != null && tokenLatency > 0) ? avgOutputTokens / (tokenLatency / 1000) : null;

    const avgTokPerSec = avgGenTokPerSec || computedTokPerSec;

    // Average each dimension across all benchmarks. Only rows with
    // dimensions_json contribute (chat-suite rows don't write dims).
    const dimAvgs = {};
    for (const d of dimNames) dimAvgs[d] = 0;
    let dimCount = 0;
    for (const row of qualityRows) {
      let dims;
      try { dims = JSON.parse(row.dimensions_json); } catch { continue; }
      if (!dims || typeof dims !== 'object') continue;
      dimCount++;
      for (const d of dimNames) {
        if (dims[d] !== undefined) dimAvgs[d] += dims[d];
      }
    }
    if (dimCount > 0) {
      for (const d of dimNames) dimAvgs[d] /= dimCount;
    }

    // When NO row in this window had dimensions_json (e.g. chat-only suite),
    // emit null so the UI can show "No dimension data" instead of misleading
    // 0.00 bars across the radar/breakdown.
    const hasDims = dimCount > 0;
    const dimensions = hasDims ? dimAvgs : null;
    const categories = hasDims ? {
      codeGen: (dimAvgs.correctness + dimAvgs.codeQuality + dimAvgs.diffAccuracy + dimAvgs.partialProgress) / 4,
      toolUse: (dimAvgs.toolEfficiency + dimAvgs.contextManagement + dimAvgs.errorHandling) / 3,
      planning: (dimAvgs.planQuality + dimAvgs.turnEconomy + dimAvgs.iterativeRefinement) / 3,
      efficiency: dimAvgs.costEfficiency,
    } : null;

    results.push({
      provider: g.provider,
      model: g.model,
      avg_score: avgComposite,
      avg_score_all: avgCompositeAll,
      score_confidence_low: scoreStats.low,
      score_confidence_high: scoreStats.high,
      score_stdev: scoreStats.stdev,
      trusted_avg_score: trustedRows.length ? trustedStats.mean : null,
      trusted_score_confidence_low: trustedRows.length ? trustedStats.low : null,
      trusted_score_confidence_high: trustedRows.length ? trustedStats.high : null,
      total_evals: n,
      successful_evals: successRows.length,
      trusted_evals: trustedRows.length,
      min_trusted_evals: MIN_TRUSTED_EVALS,
      min_n_met: trustedRows.length >= MIN_TRUSTED_EVALS,
      trust_status: trustedRows.length >= MIN_TRUSTED_EVALS ? 'trusted' : trustedRows.length > 0 ? 'provisional' : 'legacy',
      sample_count: uniq(g.rows.map(r => r.sample_id || r.benchmark_id)).length,
      dim_evals: dimCount,
      errors,
      error_rate: n > 0 ? errors / n : 0,
      success_rate: n > 0 ? successRows.length / n : 0,
      avg_latency_ms: avgLatency,
      total_cost: totalCost,
      dimensions,
      categories,
      dataset_versions: uniq(g.rows.map(r => r.dataset_version)),
      scorer_versions: uniq(g.rows.map(r => r.scorer_version)),
      evaluator_versions: uniq(g.rows.map(r => r.evaluator_version)),
      scoring_methods: uniq(g.rows.map(r => r.scoring_method)),
      repo_shas: uniq(g.rows.map(r => r.repo_sha)),
      model_snapshots: uniq(g.rows.map(r => r.model_snapshot)),
      artifact_count: g.rows.filter(r => !!r.artifact_path).length,
      last_eval_at: g.rows.reduce((max, r) => !max || r.created_at > max ? r.created_at : max, null),
      avg_input_tokens: avgInputTokens,
      avg_output_tokens: avgOutputTokens,
      avg_tok_per_sec: avgTokPerSec,
      avg_gen_tok_per_sec: avgGenTokPerSec,
      avg_total_tok_per_sec: computedTokPerSec,
    });
  }

  results.sort((a, b) => (
    (b.trusted_avg_score ?? b.avg_score ?? 0) - (a.trusted_avg_score ?? a.avg_score ?? 0)
  ));
  if (scanTruncated && results[0]) {
    results[0] = { ...results[0], truncated: true, collection_truncated: true };
  }
  return results;
}

function getBenchmarkCoverageSummary({ days, olderDays = 90 } = {}) {
  const unknownPredicate = "(model IS NULL OR model = '' OR model = 'unknown' OR provider IS NULL OR provider = '' OR provider = 'unknown')";
  let windowWhere = '1=1';
  const params = [];
  if (days) { windowWhere += " AND created_at >= datetime('now', ?)"; params.push(`-${days} days`); }

  const window = getDb().prepare(`
    SELECT
      COUNT(*) AS total_rows,
      SUM(CASE WHEN ${unknownPredicate} THEN 1 ELSE 0 END) AS unknown_rows,
      SUM(CASE WHEN NOT ${unknownPredicate} THEN 1 ELSE 0 END) AS displayed_rows,
      COUNT(DISTINCT CASE WHEN NOT ${unknownPredicate} THEN provider || '/' || model END) AS displayed_groups
    FROM eval_benchmark_runs
    WHERE ${windowWhere}
  `).get(...params);

  const legacyUnknown = getDb().prepare(`
    SELECT COUNT(*) AS count FROM eval_benchmark_runs WHERE ${unknownPredicate}
  `).get();

  let olderGroups = [];
  if (days) {
    olderGroups = getDb().prepare(`
      SELECT provider, model, COUNT(*) AS rows, MAX(created_at) AS last_seen
      FROM eval_benchmark_runs
      WHERE NOT ${unknownPredicate}
      GROUP BY provider, model
      HAVING last_seen < datetime('now', ?) AND last_seen >= datetime('now', ?)
      ORDER BY last_seen DESC
    `).all(`-${days} days`, `-${olderDays} days`);
  }

  return {
    days: days || null,
    window: {
      total_rows: Number(window?.total_rows) || 0,
      displayed_rows: Number(window?.displayed_rows) || 0,
      displayed_groups: Number(window?.displayed_groups) || 0,
      unknown_rows: Number(window?.unknown_rows) || 0,
    },
    omitted: {
      unknown_rows: Number(window?.unknown_rows) || 0,
      legacy_unknown_rows: Number(legacyUnknown?.count) || 0,
      older_groups: olderGroups.length,
      older_groups_sample: olderGroups.slice(0, 6),
    },
  };
}

function getBenchmarkRuns({ limit: lim = 20 } = {}) {
  return getDb().prepare(`
    SELECT run_id, suite, COUNT(*) AS total_prompts,
      COUNT(DISTINCT provider || '/' || model) AS providers,
      AVG(composite_score) AS avg_score,
      SUM(CASE WHEN error IS NULL THEN 1 ELSE 0 END) AS successful_prompts,
      SUM(CASE WHEN error IS NOT NULL THEN 1 ELSE 0 END) AS errors,
      SUM(CASE WHEN error IS NULL AND trusted = 1 THEN 1 ELSE 0 END) AS trusted_prompts,
      GROUP_CONCAT(DISTINCT dataset_version) AS dataset_versions,
      GROUP_CONCAT(DISTINCT scorer_version) AS scorer_versions,
      MIN(created_at) AS started_at,
      MAX(created_at) AS ended_at
    FROM eval_benchmark_runs
    GROUP BY run_id
    ORDER BY MAX(created_at) DESC
    LIMIT ?
  `).all(lim);
}

  return {
    MODEL_REGISTRY_ALIAS_SUFFIX_RE,
    _benchmarkHash,
    _benchmarkManifestProvider,
    _inferBenchmarkTrust,
    _isEmbeddingModelName,
    _normalizeBenchmarkManifestJson,
    _normalizeBenchmarkResult,
    _parseCapabilitySet,
    _safeJsonString,
    backfillDefaultBenchmarkProviders,
    backfillDefaultBenchmarkProvidersForDb,
    backfillOllamaCodingModelCapabilitiesForDb,
    getBenchmarkCoverageSummary,
    getBenchmarkLeaderboard,
    getBenchmarkLeaderboardWithDimensions,
    getBenchmarkResults,
    getBenchmarkRuns,
    insertBenchmarkResult,
    isInvalidBenchmarkResult,
    pruneUnsupportedCloudModelRegistryRowsForDb,
    purgeInvalidBenchmarkResults,
    sweepModelRegistryAnomalies,
  };
}

module.exports = createBenchmarksModule;

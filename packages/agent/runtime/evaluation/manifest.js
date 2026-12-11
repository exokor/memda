'use strict';

const crypto = require('crypto');
const path = require('path');
const { execFileSync } = require('child_process');

const DEFAULT_DATASET_VERSION = 'local-v1';
const DEFAULT_SCORER_VERSION = 'memda-eval-v2';
const DEFAULT_EVALUATOR_VERSION = 'memda-evaluator-v2';

let cachedRepoSha;

function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(stableStringify).join(',') + ']';
  return '{' + Object.keys(value).sort().map((key) => (
    JSON.stringify(key) + ':' + stableStringify(value[key])
  )).join(',') + '}';
}

function sha256(value) {
  return crypto.createHash('sha256').update(String(value ?? '')).digest('hex');
}

function hashObject(value) {
  return sha256(stableStringify(value));
}

// Default cwd is still the memda package root (two levels up from
// runtime/evaluation), not the runtime directory.
function getRepoSha(cwd = path.resolve(__dirname, '..', '..')) {
  if (cachedRepoSha !== undefined) return cachedRepoSha;
  try {
    cachedRepoSha = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim() || null;
  } catch {
    cachedRepoSha = null;
  }
  return cachedRepoSha;
}

function safeJson(value) {
  if (value == null) return null;
  if (typeof value === 'string') return value;
  try { return JSON.stringify(value); } catch { return null; }
}

function pickRunConfig(config = {}) {
  const allowed = [
    'temperature', 'seed', 'maxTokens', 'timeoutMs', 'concurrency',
    'budgetDollars', 'suite', 'taskType', 'scoringMethod',
  ];
  const out = {};
  for (const key of allowed) {
    if (config[key] !== undefined) out[key] = config[key];
  }
  return out;
}

function samplePayloadForHash(benchmark = {}) {
  return {
    id: benchmark.id || benchmark.promptId || benchmark.benchmark_id || null,
    prompt: benchmark.prompt || '',
    taskType: benchmark.taskType || null,
    difficulty: benchmark.difficulty || null,
    expectedTraits: benchmark.expectedTraits || null,
    expectedInReply: benchmark.expectedInReply || null,
    agentExpectations: benchmark.agentExpectations || null,
  };
}

function buildEvalManifest({
  suite,
  benchmark = {},
  runId,
  provider,
  model,
  runConfig = {},
  scorerVersion = DEFAULT_SCORER_VERSION,
  evaluatorVersion = DEFAULT_EVALUATOR_VERSION,
  scoringMethod,
  artifactPath,
  trusted,
} = {}) {
  const sampleId = benchmark.sampleId || benchmark.id || benchmark.promptId || benchmark.benchmark_id || null;
  const datasetVersion = benchmark.datasetVersion || `${suite || 'unknown'}:${DEFAULT_DATASET_VERSION}`;
  const datasetHash = benchmark.datasetHash || hashObject({
    suite: suite || 'unknown',
    datasetVersion,
    sample: samplePayloadForHash(benchmark),
  });
  const promptHash = sha256(benchmark.prompt || '');
  const sanitizedConfig = pickRunConfig({ ...runConfig, suite, scoringMethod });
  const repoSha = getRepoSha();

  const manifest = {
    runId: runId || null,
    suite: suite || null,
    datasetVersion,
    datasetHash,
    sampleId,
    promptHash,
    provider: provider || null,
    model: model || null,
    modelSnapshot: benchmark.modelSnapshot || model || null,
    scorerVersion,
    evaluatorVersion,
    scoringMethod: scoringMethod || null,
    repoSha,
    runConfig: sanitizedConfig,
    artifactPath: artifactPath || null,
    trusted: trusted === undefined ? null : !!trusted,
  };

  return {
    sampleId,
    datasetVersion,
    datasetHash,
    promptHash,
    repoSha,
    scorerVersion,
    evaluatorVersion,
    scoringMethod: scoringMethod || null,
    runConfigJson: safeJson(sanitizedConfig),
    evalManifestJson: safeJson(manifest),
    artifactPath: artifactPath || null,
    modelSnapshot: benchmark.modelSnapshot || model || null,
    temperature: sanitizedConfig.temperature ?? null,
    seed: sanitizedConfig.seed ?? null,
  };
}

function decorateBenchmarkResult(entry = {}, context = {}) {
  const suite = entry.suite || context.suite;
  const benchmark = {
    ...(context.benchmark || {}),
    id: entry.promptId || entry.benchmark_id || context.benchmark?.id,
    prompt: entry.prompt || context.benchmark?.prompt,
    taskType: entry.taskType || context.benchmark?.taskType,
    difficulty: entry.difficulty || context.benchmark?.difficulty,
  };
  const manifest = buildEvalManifest({
    suite,
    benchmark,
    runId: entry.runId || context.runId,
    provider: entry.provider || context.provider,
    model: entry.model || context.model,
    runConfig: context.runConfig || {},
    scorerVersion: entry.scorerVersion || context.scorerVersion,
    evaluatorVersion: entry.evaluatorVersion || context.evaluatorVersion,
    scoringMethod: entry.scoringMethod || context.scoringMethod,
    artifactPath: entry.artifactPath || context.artifactPath,
    trusted: entry.trusted ?? context.trusted,
  });

  return {
    ...entry,
    sampleId: entry.sampleId || manifest.sampleId,
    datasetVersion: entry.datasetVersion || manifest.datasetVersion,
    datasetHash: entry.datasetHash || manifest.datasetHash,
    promptHash: entry.promptHash || manifest.promptHash,
    repoSha: entry.repoSha || manifest.repoSha,
    scorerVersion: entry.scorerVersion || manifest.scorerVersion,
    evaluatorVersion: entry.evaluatorVersion || manifest.evaluatorVersion,
    scoringMethod: entry.scoringMethod || manifest.scoringMethod,
    runConfigJson: entry.runConfigJson || manifest.runConfigJson,
    evalManifestJson: entry.evalManifestJson || manifest.evalManifestJson,
    artifactPath: entry.artifactPath || manifest.artifactPath,
    modelSnapshot: entry.modelSnapshot || manifest.modelSnapshot,
    temperature: entry.temperature ?? manifest.temperature,
    seed: entry.seed ?? manifest.seed,
  };
}

module.exports = {
  DEFAULT_DATASET_VERSION,
  DEFAULT_SCORER_VERSION,
  DEFAULT_EVALUATOR_VERSION,
  stableStringify,
  sha256,
  hashObject,
  getRepoSha,
  buildEvalManifest,
  decorateBenchmarkResult,
};

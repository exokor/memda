'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const { createClient } = require('../../llm/client');
const { resolveModelName } = require('./agent-runner');
const { decorateBenchmarkResult, DEFAULT_SCORER_VERSION } = require('./manifest');

const SUITE_NAME = 'livecodebench';
const CACHE_DIR = path.join(os.homedir(), '.memda', 'eval-cache');
const CACHE_FILE = path.join(CACHE_DIR, 'livecodebench.json');
const CACHE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000; // 7 days

// LiveCodeBench HuggingFace dataset (release_v6)
const DATASET_URL = 'https://huggingface.co/datasets/livecodebench/code_generation_lite/resolve/main/release_v6.json';

/**
 * Download and cache the LiveCodeBench dataset.
 * @returns {Promise<Array>} Array of competitive programming tasks
 */
async function loadLiveCodeBenchDataset() {
  fs.mkdirSync(CACHE_DIR, { recursive: true });

  // Check cache freshness
  if (fs.existsSync(CACHE_FILE)) {
    const stat = fs.statSync(CACHE_FILE);
    if (Date.now() - stat.mtimeMs < CACHE_MAX_AGE_MS) {
      try {
        const data = JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8'));
        if (Array.isArray(data) && data.length > 0) return data;
      } catch { /* expected: the cache file is written by the download below and can be truncated
        if that write was interrupted, so JSON.parse throws. Falling out of this branch without
        returning takes the function to the download path, which overwrites the cache — the caller
        still receives a complete dataset, just after a refetch. */ }
    }
  }

  console.log('[livecodebench] Downloading LiveCodeBench dataset...');
  const resp = await fetch(DATASET_URL, { signal: AbortSignal.timeout(60000) });
  if (!resp.ok) {
    throw new Error(`Failed to download LiveCodeBench: ${resp.status} ${resp.statusText}`);
  }

  const raw = await resp.json();
  const tasks = Array.isArray(raw) ? raw : Object.values(raw);

  fs.writeFileSync(CACHE_FILE, JSON.stringify(tasks, null, 2));
  console.log(`[livecodebench] Cached ${tasks.length} tasks`);

  return tasks;
}

/**
 * Extract code from LLM response, stripping markdown fences.
 */
function extractCode(response) {
  if (!response) return '';
  const fenceMatch = response.match(/```(?:python)?\s*\n([\s\S]*?)```/);
  if (fenceMatch) return fenceMatch[1].trim();
  return response.trim();
}

/**
 * Map difficulty based on contest rating or task metadata.
 */
function taskDifficulty(task) {
  const rating = task.difficulty_rating || task.rating || 0;
  if (rating <= 1200) return 'easy';
  if (rating <= 1800) return 'medium';
  return 'hard';
}

/**
 * Run a single LiveCodeBench task.
 * Competitive programming format: stdin -> stdout.
 *
 * @param {object} task - LiveCodeBench task
 * @param {object} options - { provider, model, providerType, config }
 * @returns {Promise<object>} Result
 */
async function runLiveCodeBenchTask(task, options = {}) {
  const { provider, model, providerType, config } = options;
  const startTime = Date.now();

  let client = provider;
  if (!client && providerType) {
    client = createClient(providerType, config || {});
  }
  if (!client) throw new Error('provider or providerType required');

  // Build prompt from task description
  const prompt = task.question_content || task.prompt || task.description || '';
  const taskPrompt = `Solve the following competitive programming problem in Python. Read input from stdin and print output to stdout.\n\n${prompt}\n\nReturn ONLY the complete Python solution, nothing else.`;

  let response = '';
  let error = null;
  let usage = null;

  try {
    const result = await client.chat({
      model: model || 'claude-haiku-4-5-20251001',
      messages: [{ role: 'user', content: taskPrompt }],
      maxTokens: 2048,
    });
    response = result.content || '';
    usage = result.usage || null;
  } catch (err) {
    error = err.message;
    return {
      taskId: task.question_id || task.task_id || 'unknown',
      passed: false,
      score: { composite: 0, dimensions: {} },
      latencyMs: Date.now() - startTime,
      error,
    };
  }

  const latencyMs = Date.now() - startTime;
  const code = extractCode(response);

  // Run against test cases
  let passedCount = 0;
  let totalCases = 0;
  const testCases = task.test_cases || task.public_test_cases || [];

  if (code && testCases.length > 0) {
    const tmpDir = path.join(os.tmpdir(), `lcb-${crypto.randomUUID().slice(0, 8)}`);
    fs.mkdirSync(tmpDir, { recursive: true });

    try {
      const solutionFile = path.join(tmpDir, 'solution.py');
      fs.writeFileSync(solutionFile, code);

      for (const tc of testCases) {
        totalCases++;
        const input = tc.input || tc.stdin || '';
        const expectedOutput = (tc.output || tc.stdout || tc.expected_output || '').trim();

        try {
          const result = execFileSync('python3', [solutionFile], {
            input,
            timeout: 10000,
            stdio: ['pipe', 'pipe', 'pipe'],
            cwd: tmpDir,
          });
          const actualOutput = result.toString().trim();
          if (actualOutput === expectedOutput) passedCount++;
        } catch {
          /* expected: execFileSync of the candidate solution throws on a non-zero exit, a crash,
             or the 10s timeout — for a competitive-programming judge those ARE the failing
             verdict for this test case. `passedCount` is simply not incremented while
             `totalCases` already was, so the failure is carried in the pass rate the caller
             receives. */
        }
      }
    } finally {
      try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* expected: this
        finally runs after every test case has been counted into passedCount/totalCases —
        throwing on a temp-dir unlink (a python3 child still holding a handle) would replace a
        real pass rate with a cleanup error. tmpDir is `lcb-<uuid8>` under os.tmpdir(), so a
        survivor collides with nothing and is reaped with the OS temp directory. */ }
    }
  }

  const passed = totalCases > 0 && passedCount === totalCases;
  const passRate = totalCases > 0 ? passedCount / totalCases : 0;

  // Cost estimation
  let costDollars = 0;
  try {
    const { estimateProviderCost } = require('./head-to-head');
    costDollars = estimateProviderCost(usage || {}, providerType || 'anthropic');
  } catch { /* expected: the lazy require of ./head-to-head throws MODULE_NOT_FOUND in installs
    that ship without it, and estimateProviderCost throws for a provider it has no price table
    for. `costDollars` keeps its 0 initializer, which the returned result reports as a zero cost —
    the pass rate and score dimensions computed above are unaffected. */ }

  const dimensions = {
    correctness: passRate,
    codeQuality: code ? 0.5 : 0,
  };
  const composite = dimensions.correctness * 0.85 + dimensions.codeQuality * 0.15;

  return {
    taskId: task.question_id || task.task_id || 'unknown',
    passed,
    passedCases: passedCount,
    totalCases,
    score: { composite, dimensions },
    latencyMs,
    costDollars,
    response: response.slice(0, 2000),
    error: error || null,
    usage,
  };
}

/**
 * Run the full LiveCodeBench suite.
 */
async function runLiveCodeBenchSuite(options = {}) {
  const { brain, providerType, config, model, maxTasks, signal, afterDate, runId: providedRunId } = options;

  let allTasks = await loadLiveCodeBenchDataset();

  // Filter by date to avoid contamination
  if (afterDate) {
    allTasks = allTasks.filter(t => {
      const date = t.contest_date || t.date || '';
      return date >= afterDate;
    });
  }

  const tasks = maxTasks ? allTasks.slice(0, maxTasks) : allTasks;
  const client = createClient(providerType || 'anthropic', config || {});
  const runId = providedRunId || crypto.randomUUID();
  const results = [];
  let totalPassed = 0;

  console.log(`[livecodebench] Running ${tasks.length} tasks with ${model || 'default'}...`);

  for (const task of tasks) {
    if (signal?.aborted) break;

    const result = await runLiveCodeBenchTask(task, { provider: client, model, providerType });
    results.push(result);
    if (result.passed) totalPassed++;

    console.log(`  ${result.passed ? 'PASS' : 'FAIL'} ${result.taskId} (${result.latencyMs}ms, ${result.passedCases || 0}/${result.totalCases || 0} cases)`);

    // Store in brain
    if (brain && typeof brain.insertBenchmarkResult === 'function') {
      try {
        const scoringMethod = 'executable-tests';
        const prompt = task.question_content || task.prompt || task.description || '';
        brain.insertBenchmarkResult(decorateBenchmarkResult({
          runId,
          suite: SUITE_NAME,
          promptId: result.taskId,
          taskType: 'coding',
          difficulty: taskDifficulty(task),
          provider: providerType || 'unknown',
          model: resolveModelName(model),
          prompt: prompt.slice(0, 2000),
          response: result.response || '',
          traitScore: null,
          compositeScore: result.score.composite,
          latencyMs: result.latencyMs,
          error: result.error || null,
          costDollars: result.costDollars || null,
          testsBefore: null,
          testsAfter: result.passedCases || 0,
          totalTests: result.totalCases || 0,
          dimensionsJson: JSON.stringify(result.score.dimensions),
          harnessId: 'livecodebench-adapter',
          datasetVersion: 'livecodebench:release_v6',
          scorerVersion: DEFAULT_SCORER_VERSION,
          scoringMethod,
          trusted: !result.error,
          runConfig: { maxTasks, afterDate, scoringMethod },
        }, {
          suite: SUITE_NAME,
          benchmark: {
            id: result.taskId,
            prompt,
            taskType: 'coding',
            difficulty: taskDifficulty(task),
            datasetVersion: 'livecodebench:release_v6',
          },
          runId,
          provider: providerType || 'unknown',
          model: resolveModelName(model),
          scorerVersion: DEFAULT_SCORER_VERSION,
          scoringMethod,
          trusted: !result.error,
          runConfig: { maxTasks, afterDate, scoringMethod },
        }));
      } catch { /* expected: brain.insertBenchmarkResult only mirrors an already-scored task into
        eval_benchmark_runs; it throws on a write-locked brain. `result` is already accumulated in
        this loop's totals and in the array the function returns, so pass@1 and the report are
        computed from the run itself — only the persisted trend row is lost. */ }
    }
  }

  const passAt1 = tasks.length > 0 ? totalPassed / tasks.length : 0;

  return {
    runId,
    suite: SUITE_NAME,
    model: resolveModelName(model),
    totalTasks: tasks.length,
    passed: totalPassed,
    passAt1,
    avgScore: results.reduce((s, r) => s + r.score.composite, 0) / Math.max(results.length, 1),
    totalCost: results.reduce((s, r) => s + (r.costDollars || 0), 0),
    results,
  };
}

module.exports = {
  runCli,
  SUITE_NAME,
  loadLiveCodeBenchDataset,
  extractCode,
  runLiveCodeBenchTask,
  runLiveCodeBenchSuite,
};

// ── CLI entry point ─────────────────────────────────────
// Previously export-only: reachable solely through eval/run-eval.js --suite
// livecodebench, with no way to inspect it in isolation.
function runCli() {
  const args = process.argv.slice(2);
  const has = (f) => args.includes(f);
  const val = (f, d) => { const i = args.indexOf(f); return i >= 0 ? args[i + 1] : d; };
  if (has('--help')) {
    console.log('Usage: node eval/livecodebench-adapter.js [--dry-run] [--max-tasks N] [--after-date YYYY-MM-DD]');
    console.log('  --dry-run   resolve the dataset only; make ZERO model calls');
    process.exit(0);
  }
  (async () => {
    const maxTasks = Number(val('--max-tasks', '0')) || null;
    const afterDate = val('--after-date', null);
    if (has('--dry-run')) {
      const tasks = await loadLiveCodeBenchDataset({ afterDate });
      const n = maxTasks ? Math.min(maxTasks, tasks.length) : tasks.length;
      console.log(JSON.stringify({ ok: true, suite: SUITE_NAME, tasksResolved: n, afterDate, modelCalls: 0 }, null, 2));
      return;
    }
    console.error('Refusing to run without --dry-run: this adapter needs a provider and a brain.');
    console.error('Run it through: node eval/run-eval.js --suite livecodebench');
    process.exitCode = 2;
  })().catch((err) => { console.error(`livecodebench-adapter failed: ${err.message}`); process.exitCode = 1; });
}

if (require.main === module) runCli();

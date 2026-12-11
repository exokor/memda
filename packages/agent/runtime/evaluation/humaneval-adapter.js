'use strict';
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const { createClient } = require('../../llm/client');
const { resolveModelName } = require('./agent-runner');
const { decorateBenchmarkResult, DEFAULT_SCORER_VERSION } = require('./manifest');

const SUITE_NAME = 'humaneval-plus';
const CACHE_DIR = path.join(os.homedir(), '.memda', 'eval-cache');
const CACHE_FILE = path.join(CACHE_DIR, 'humaneval-plus.json');
const CACHE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000; // 7 days

// EvalPlus HumanEval+ dataset URL (JSON format)
const DATASET_URL = 'https://raw.githubusercontent.com/evalplus/evalplus/master/evalplus/data/humaneval.json';

/**
 * Download and cache the HumanEval+ dataset.
 * @returns {Promise<Array>} Array of HumanEval tasks
 */
async function loadHumanEvalDataset() {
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

  // Download dataset
  console.log('[humaneval] Downloading HumanEval+ dataset...');
  const resp = await fetch(DATASET_URL, { signal: AbortSignal.timeout(30000) });
  if (!resp.ok) {
    throw new Error(`Failed to download HumanEval+ dataset: ${resp.status} ${resp.statusText}`);
  }

  const raw = await resp.json();

  // Dataset can be object keyed by task_id or array
  let tasks;
  if (Array.isArray(raw)) {
    tasks = raw;
  } else if (typeof raw === 'object') {
    tasks = Object.entries(raw).map(([id, task]) => ({
      task_id: id,
      ...task,
    }));
  } else {
    throw new Error('Unexpected HumanEval+ dataset format');
  }

  // Cache
  fs.writeFileSync(CACHE_FILE, JSON.stringify(tasks, null, 2));
  console.log(`[humaneval] Cached ${tasks.length} tasks`);

  return tasks;
}

/**
 * Extract code from an LLM response, stripping markdown fences.
 */
function extractCode(response) {
  if (!response) return '';

  // Try to extract from markdown code block
  const fenceMatch = response.match(/```(?:python)?\s*\n([\s\S]*?)```/);
  if (fenceMatch) return fenceMatch[1].trim();

  // If no fence, try to find a function definition
  const funcMatch = response.match(/((?:def|class)\s+[\s\S]*)/);
  if (funcMatch) return funcMatch[1].trim();

  // Return as-is
  return response.trim();
}

/**
 * Map difficulty based on task index (rough heuristic).
 */
function taskDifficulty(taskId) {
  const num = parseInt((taskId || '').replace(/\D/g, ''), 10);
  if (num < 50) return 'easy';
  if (num < 120) return 'medium';
  return 'hard';
}

/**
 * Run a single HumanEval task.
 * @param {object} task - HumanEval task object
 * @param {object} options - { provider (client instance), model, providerType, config }
 * @returns {Promise<object>} Result with score and metadata
 */
async function runHumanEvalTask(task, options = {}) {
  const { provider, model, providerType, config } = options;
  const startTime = Date.now();

  let client = provider;
  if (!client && providerType) {
    client = createClient(providerType, config || {});
  }
  if (!client) throw new Error('provider or providerType is required');

  const taskPrompt = `Complete the following Python function. Return ONLY the complete function implementation, nothing else.\n\n${task.prompt}`;

  let response = '';
  let error = null;
  let usage = null;

  try {
    const result = await client.chat({
      model: model || 'claude-haiku-4-5-20251001',
      messages: [{ role: 'user', content: taskPrompt }],
      maxTokens: 1024,
    });
    response = result.content || '';
    usage = result.usage || null;
  } catch (err) {
    error = err.message;
    return {
      taskId: task.task_id,
      passed: false,
      score: { composite: 0, dimensions: {} },
      latencyMs: Date.now() - startTime,
      error,
      response: '',
    };
  }

  const latencyMs = Date.now() - startTime;
  const code = extractCode(response);

  // Write code + tests to temp file and run
  let passed = false;
  let testError = null;

  if (code) {
    const tmpDir = path.join(os.tmpdir(), `humaneval-${crypto.randomUUID().slice(0, 8)}`);
    fs.mkdirSync(tmpDir, { recursive: true });
    const tmpFile = path.join(tmpDir, 'solution.py');

    try {
      // Build test file: generated code + test harness
      const testCode = task.test || '';
      const entryPoint = task.entry_point || '';

      // Combine: generated function + test code + check call
      let fullCode = code + '\n\n' + testCode;
      if (entryPoint && testCode.includes('check(')) {
        fullCode += `\ncheck(${entryPoint})\n`;
      }

      fs.writeFileSync(tmpFile, fullCode);

      execFileSync('python3', [tmpFile], {
        timeout: 30000,
        stdio: 'pipe',
        cwd: tmpDir,
      });
      passed = true;
    } catch (err) {
      testError = (err.stderr ? err.stderr.toString() : err.message).slice(0, 500);
    } finally {
      try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* expected: this
        finally runs after `passed`/`testError` have already recorded the python3 outcome —
        throwing on a temp-dir unlink (a python3 child still holding a handle) would replace a
        real pass/fail with a cleanup error. tmpDir is `humaneval-<uuid8>` under os.tmpdir(), so a
        survivor collides with nothing and is reaped with the OS temp directory. */ }
    }
  }

  // Score dimensions
  const dimensions = {
    correctness: passed ? 1.0 : 0.0,
    codeQuality: scoreHumanEvalQuality(code),
  };
  const composite = dimensions.correctness * 0.8 + dimensions.codeQuality * 0.2;

  // Estimate cost
  let costDollars = 0;
  try {
    const { estimateProviderCost } = require('./head-to-head');
    costDollars = estimateProviderCost(usage || {}, providerType || 'anthropic');
  } catch { /* expected: the lazy require of ./head-to-head throws MODULE_NOT_FOUND in installs
    that ship without it, and estimateProviderCost throws for a provider it has no price table
    for. `costDollars` keeps its 0 initializer, which the returned result reports as a zero cost —
    the pass/fail and score dimensions computed above are unaffected. */ }

  return {
    taskId: task.task_id,
    passed,
    score: { composite, dimensions },
    latencyMs,
    costDollars,
    response: response.slice(0, 2000),
    code: code.slice(0, 2000),
    error: error || null,
    testError: testError || null,
    usage,
  };
}

/**
 * Score code quality heuristically.
 */
function scoreHumanEvalQuality(code) {
  if (!code) return 0;
  let score = 0.5;
  if (/"""[\s\S]*?"""|'''[\s\S]*?'''/.test(code)) score += 0.15; // has docstring
  if (/if\s+.*(?:None|not\s|len\(|==\s*0)/.test(code)) score += 0.15; // edge case handling
  if (code.split('\n').length > 2) score += 0.1; // non-trivial
  if (!/\bprint\b/.test(code)) score += 0.1; // no debug prints
  return Math.min(1, score);
}

/**
 * Run the full HumanEval+ suite.
 * @param {object} options
 * @param {object} [options.brain] - Brain instance for storing results
 * @param {string} options.providerType - Provider type (anthropic, openai, etc.)
 * @param {object} [options.config] - Provider config (apiKey, baseUrl)
 * @param {string} options.model - Model ID
 * @param {number} [options.maxTasks] - Limit number of tasks (default: all)
 * @param {AbortSignal} [options.signal] - Abort signal
 * @returns {Promise<object>} Suite results
 */
async function runHumanEvalSuite(options = {}) {
  const { brain, providerType, config, model, maxTasks, signal, runId: providedRunId } = options;

  const allTasks = await loadHumanEvalDataset();
  const tasks = maxTasks ? allTasks.slice(0, maxTasks) : allTasks;

  const client = createClient(providerType || 'anthropic', config || {});
  const runId = providedRunId || crypto.randomUUID();
  const results = [];
  let totalPassed = 0;

  console.log(`[humaneval] Running ${tasks.length} tasks with ${model || 'default'}...`);

  for (const task of tasks) {
    if (signal?.aborted) break;

    const result = await runHumanEvalTask(task, { provider: client, model, providerType });
    results.push(result);

    if (result.passed) totalPassed++;

    console.log(`  ${result.passed ? 'PASS' : 'FAIL'} ${task.task_id} (${result.latencyMs}ms)`);

    // Store in brain
    if (brain && typeof brain.insertBenchmarkResult === 'function') {
      try {
        const scoringMethod = 'executable-tests';
        brain.insertBenchmarkResult(decorateBenchmarkResult({
          runId,
          suite: SUITE_NAME,
          promptId: task.task_id,
          taskType: 'coding',
          difficulty: taskDifficulty(task.task_id),
          provider: providerType || 'unknown',
          model: resolveModelName(model),
          prompt: task.prompt,
          response: result.response || '',
          traitScore: null,
          compositeScore: result.score.composite,
          latencyMs: result.latencyMs,
          error: result.error || null,
          costDollars: result.costDollars || null,
          testsBefore: null,
          testsAfter: result.passed ? 1 : 0,
          totalTests: 1,
          dimensionsJson: JSON.stringify(result.score.dimensions),
          modelMetadataJson: JSON.stringify({ testError: result.testError || null }),
          harnessId: 'humaneval-adapter',
          datasetVersion: 'humaneval-plus:evalplus-master',
          scorerVersion: DEFAULT_SCORER_VERSION,
          scoringMethod,
          trusted: !result.error,
          runConfig: { maxTasks, scoringMethod },
        }, {
          suite: SUITE_NAME,
          benchmark: {
            id: task.task_id,
            prompt: task.prompt,
            taskType: 'coding',
            difficulty: taskDifficulty(task.task_id),
            datasetVersion: 'humaneval-plus:evalplus-master',
          },
          runId,
          provider: providerType || 'unknown',
          model: resolveModelName(model),
          scorerVersion: DEFAULT_SCORER_VERSION,
          scoringMethod,
          trusted: !result.error,
          runConfig: { maxTasks, scoringMethod },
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
  loadHumanEvalDataset,
  extractCode,
  runHumanEvalTask,
  runHumanEvalSuite,
  scoreHumanEvalQuality,
};

// ── CLI entry point ─────────────────────────────────────
// Previously export-only: reachable solely through eval/run-eval.js --suite
// humaneval-plus, with no way to inspect it in isolation. Extracted verbatim
// into runCli() so both this module and the legacy eval/ wrapper
// (run directly) keep the exact same CLI behavior.
function runCli() {
  const args = process.argv.slice(2);
  const has = (f) => args.includes(f);
  const val = (f, d) => { const i = args.indexOf(f); return i >= 0 ? args[i + 1] : d; };
  if (has('--help')) {
    console.log('Usage: node eval/humaneval-adapter.js [--dry-run] [--max-tasks N]');
    console.log('  --dry-run   resolve the dataset only; make ZERO model calls');
    process.exit(0);
  }
  (async () => {
    const maxTasks = Number(val('--max-tasks', '0')) || null;
    if (has('--dry-run')) {
      const tasks = await loadHumanEvalDataset();
      const n = maxTasks ? Math.min(maxTasks, tasks.length) : tasks.length;
      console.log(JSON.stringify({ ok: true, suite: SUITE_NAME, tasksResolved: n, modelCalls: 0 }, null, 2));
      return;
    }
    console.error('Refusing to run without --dry-run: this adapter needs a provider and a brain.');
    console.error('Run it through: node eval/run-eval.js --suite humaneval-plus');
    process.exitCode = 2;
  })().catch((err) => { console.error(`humaneval-adapter failed: ${err.message}`); process.exitCode = 1; });
}

if (require.main === module) runCli();

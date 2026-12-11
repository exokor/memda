'use strict';

/**
 * SWE-bench Lite adapter for Memda evaluation pipeline.
 *
 * Downloads the SWE-bench Lite dataset from HuggingFace (JSON),
 * maps tasks to Memda prompt format, and delegates execution
 * to Docker containers (or returns placeholder results when Docker
 * is unavailable).
 *
 * Results are stored with suite = 'swebench-lite'.
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const https = require('https');
const crypto = require('crypto');
const { resolveModelName } = require('./agent-runner');
const { decorateBenchmarkResult, DEFAULT_SCORER_VERSION } = require('./manifest');

const CACHE_DIR = path.join(os.homedir(), '.memda', 'swebench-cache');
const DATASET_URL =
  'https://raw.githubusercontent.com/princeton-nlp/SWE-bench/main/swebench/collect/tasks/swe-bench-lite.json';
const CACHE_FILE = path.join(CACHE_DIR, 'swe-bench-lite.json');

/**
 * Download and cache the SWE-bench Lite dataset.
 * Returns the parsed JSON array of tasks.
 */
async function downloadDataset() {
  fs.mkdirSync(CACHE_DIR, { recursive: true });

  // Return cached version if it exists and is less than 7 days old
  if (fs.existsSync(CACHE_FILE)) {
    const stat = fs.statSync(CACHE_FILE);
    const ageMs = Date.now() - stat.mtimeMs;
    if (ageMs < 7 * 24 * 60 * 60 * 1000) {
      return JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8'));
    }
  }

  // Download from HuggingFace / GitHub mirror
  const data = await new Promise((resolve, reject) => {
    const request = (url, redirectCount = 0) => {
      if (redirectCount > 5) return reject(new Error('Too many redirects'));

      https.get(url, { headers: { 'User-Agent': 'memda-eval/1.0' } }, (res) => {
        // Follow redirects
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          return request(res.headers.location, redirectCount + 1);
        }
        if (res.statusCode !== 200) {
          return reject(new Error(`HTTP ${res.statusCode} fetching SWE-bench dataset`));
        }

        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
        res.on('error', reject);
      }).on('error', reject);
    };
    request(DATASET_URL);
  });

  fs.writeFileSync(CACHE_FILE, data, 'utf8');
  return JSON.parse(data);
}

/**
 * Convert a SWE-bench task to Memda prompt format.
 *
 * @param {Object} task - SWE-bench task with instance_id, repo,
 *   base_commit, problem_statement, hints_text, test_patch, patch
 * @returns {Object} Memda-compatible benchmark entry
 */
function mapTaskToPrompt(task) {
  let prompt = `Fix the following issue in ${task.repo}:\n\n${task.problem_statement}`;
  if (task.hints_text) {
    prompt += `\n\nHints:\n${task.hints_text}`;
  }

  return {
    id: task.instance_id,
    prompt,
    suite: 'swebench-lite',
    repo: task.repo,
    baseCommit: task.base_commit,
    goldenPatch: task.patch,
    testPatch: task.test_patch,
  };
}

/**
 * Run a single SWE-bench task.
 *
 * This is the adapter layer: actual execution depends on Docker
 * availability. When Docker is present, delegates to swebench-docker.js
 * to spin up a container, apply the agent's patch, and run the test suite.
 *
 * @param {Object} task - Mapped task from mapTaskToPrompt()
 * @param {Object} options
 * @param {Function} options.runAgentLoop - The agent orchestrator function
 * @param {Object}   options.brain - Memda brain instance (for DB / keys)
 * @param {Object}   options.provider - LLM provider client
 * @param {string}   options.model - Model ID to use
 * @param {number}   options.timeoutMs - Timeout in ms (default 900000 = 15min)
 * @returns {Object} Result with { taskId, success, score, error, ... }
 */
async function runSWEBenchTask(task, options = {}) {
  const { runAgentLoop, brain, provider, model, timeoutMs = 900_000 } = options;

  const mapped = typeof task.prompt === 'string' ? task : mapTaskToPrompt(task);
  const startTime = Date.now();

  // Check Docker availability
  let dockerAvailable = false;
  try {
    const docker = require('./swebench-docker');
    dockerAvailable = await docker.isDockerAvailable();
  } catch {
    dockerAvailable = false;
  }

  if (!dockerAvailable) {
    return {
      taskId: mapped.id,
      suite: 'swebench-lite',
      success: false,
      error: 'Docker not available — SWE-bench tasks require Docker for sandboxed execution',
      score: { composite: 0, dimensions: {} },
      elapsedMs: Date.now() - startTime,
    };
  }

  // Docker-based execution
  const docker = require('./swebench-docker');
  let containerId = null;

  try {
    // 1. Build container with the repo at the base commit
    containerId = await docker.buildContainer(mapped.repo, mapped.baseCommit);

    // 2. Apply test patch so the new tests exist
    if (mapped.testPatch) {
      await docker.applyPatch(containerId, mapped.testPatch);
    }

    // 3. Run the agent to produce a fix
    // The agent receives the issue description and must produce a patch
    let agentResult = null;
    if (runAgentLoop) {
      try {
        let timeoutHandle;
        agentResult = await Promise.race([
          runAgentLoop(mapped.prompt, {
            brain,
            provider,
            model,
            maxTurns: 30,
            persistTranscript: false,
          }),
          new Promise((_, reject) => {
            timeoutHandle = setTimeout(() => reject(new Error('Agent timeout')), timeoutMs);
            if (typeof timeoutHandle.unref === 'function') timeoutHandle.unref();
          }),
        ]);
        if (timeoutHandle) clearTimeout(timeoutHandle);
      } catch (err) {
        return {
          taskId: mapped.id,
          suite: 'swebench-lite',
          success: false,
          error: `Agent execution failed: ${err.message}`,
          score: { composite: 0, dimensions: {} },
          elapsedMs: Date.now() - startTime,
        };
      }
    }

    // 4. Apply agent's produced patch
    if (agentResult?.patch) {
      await docker.applyPatch(containerId, agentResult.patch);
    }

    // 5. Run tests to determine pass/fail
    const testResult = await docker.runTests(containerId, 'python -m pytest --tb=short -q');
    const passed = testResult.exitCode === 0;

    // 6. Score with Memda's 11-dimension scorer if available
    let score = { composite: passed ? 1.0 : 0.0, dimensions: {} };
    try {
      const { scoreAgentResult } = require('./agent-scorer');
      if (scoreAgentResult && agentResult) {
        score = scoreAgentResult({
          success: passed,
          actualToolCalls: agentResult.toolCalls || [],
          turnCount: agentResult.turns || 0,
          fileChanges: agentResult.fileChanges || [],
        }, {
          expectedToolCalls: ['read_file', 'edit_file', 'glob'],
          maxTurns: 30,
        });
        // Override correctness with binary pass/fail from tests
        if (score.dimensions) {
          score.dimensions.correctness = passed ? 1.0 : 0.0;
        }
      }
    } catch {
      /* expected: the rubric scorer is a refinement layer over an already-decided verdict —
         `passed` comes from the container's own test run and `score` already holds the binary
         result before this block. A missing scoreAgentResult (MODULE_NOT_FOUND) or a rubric
         throw therefore costs the extra dimensions, not the pass/fail the suite reports. */
    }

    return {
      taskId: mapped.id,
      suite: 'swebench-lite',
      success: passed,
      score,
      testOutput: testResult.stdout?.slice(0, 2000),
      agentTurns: agentResult?.turns || 0,
      elapsedMs: Date.now() - startTime,
    };
  } finally {
    // Cleanup container
    if (containerId) {
      try { await docker.cleanup(containerId); } catch { /* expected: docker.cleanup already
        swallows its own `docker rm -f` failure, so what can still reject here is the docker CLI
        being gone mid-run. This finally executes after both the scored return and the failure
        return above have been built — a container-teardown error must not replace a task's real
        verdict. The container id is printed by `docker ps -a` for a manual sweep. */ }
    }
  }
}

/**
 * Load the curated 30-task subset (swebench-lite-30.json).
 * These are selected for diversity across repos, difficulty, and category.
 */
/**
 * The curated subset file was DELETED. It only ever carried
 * {instance_id, repo, difficulty, category, description} — no problem_statement,
 * base_commit, test_patch or FAIL_TO_PASS — so it could never score anything on
 * its own; it looked like a runnable benchmark and was a bookmark list.
 * The SWE-bench tier was cut (it needed more Docker image space
 * than was available, and it gated nothing).
 *
 * Fail loudly rather than resurrecting a misleading file: a silent empty suite
 * would report "0 tasks, all passed".
 */
async function loadCuratedSubset() {
  throw new Error(
    'SWE-bench tier was cut. '
    + 'eval/benchmarks/swebench-lite-30.json was deleted because it carried no ground truth. '
    + 'To restore this tier, pin a real SWE-bench Verified subset with problem_statement, '
    + 'base_commit, test_patch and FAIL_TO_PASS, and reinstate the disk preflight.',
  );
}

async function runSWEBenchSuite(options = {}) {
  const {
    brain,
    runAgentLoop,
    provider,
    providerType,
    model,
    maxTasks,
    signal,
    timeoutMs,
    runId: providedRunId,
  } = options;

  const allTasks = await loadCuratedSubset();
  const tasks = maxTasks ? allTasks.slice(0, maxTasks) : allTasks;
  const runId = providedRunId || crypto.randomUUID();
  const results = [];
  let totalPassed = 0;

  for (const rawTask of tasks) {
    if (signal?.aborted) break;

    const mapped = mapTaskToPrompt(rawTask);
    const result = await runSWEBenchTask(mapped, {
      brain,
      runAgentLoop,
      provider,
      model,
      timeoutMs,
    });
    results.push(result);
    if (result.success) totalPassed++;

    if (brain && typeof brain.insertBenchmarkResult === 'function') {
      try {
        const scoringMethod = 'swebench-docker-tests';
        brain.insertBenchmarkResult(decorateBenchmarkResult({
          runId,
          suite: 'swebench-lite',
          promptId: mapped.id,
          taskType: 'coding-agent',
          difficulty: rawTask.difficulty || 'medium',
          provider: providerType || 'unknown',
          model: resolveModelName(model),
          prompt: mapped.prompt,
          response: result.testOutput || '',
          traitScore: null,
          compositeScore: result.score?.composite || 0,
          latencyMs: result.elapsedMs || null,
          error: result.error || null,
          testsBefore: null,
          testsAfter: result.success ? 1 : 0,
          totalTests: result.error ? 0 : 1,
          dimensionsJson: JSON.stringify(result.score?.dimensions || {}),
          modelMetadataJson: JSON.stringify({
            repo: mapped.repo,
            baseCommit: mapped.baseCommit,
            agentTurns: result.agentTurns || 0,
            testOutput: result.testOutput || null,
          }),
          harnessId: 'swebench-adapter',
          datasetVersion: 'swebench-lite:curated-30',
          scorerVersion: DEFAULT_SCORER_VERSION,
          scoringMethod,
          trusted: !result.error,
          runConfig: { maxTasks, timeoutMs, scoringMethod },
        }, {
          suite: 'swebench-lite',
          benchmark: {
            id: mapped.id,
            prompt: mapped.prompt,
            taskType: 'coding-agent',
            difficulty: rawTask.difficulty || 'medium',
            datasetVersion: 'swebench-lite:curated-30',
          },
          runId,
          provider: providerType || 'unknown',
          model: resolveModelName(model),
          scorerVersion: DEFAULT_SCORER_VERSION,
          scoringMethod,
          trusted: !result.error,
          runConfig: { maxTasks, timeoutMs, scoringMethod },
        }));
      } catch { /* expected: brain.insertBenchmarkResult only mirrors an already-scored task into
        eval_benchmark_runs; it throws on a write-locked brain. `result` is already in the array
        this function returns and in the totals below, so a dropped row costs the trend history,
        never the reported suite outcome. */ }
    }
  }

  return {
    runId,
    suite: 'swebench-lite',
    model: resolveModelName(model),
    totalTasks: tasks.length,
    passed: totalPassed,
    passAt1: tasks.length > 0 ? totalPassed / tasks.length : 0,
    avgScore: results.reduce((s, r) => s + (r.score?.composite || 0), 0) / Math.max(results.length, 1),
    totalCost: results.reduce((s, r) => s + (r.costDollars || 0), 0),
    results,
  };
}

module.exports = {
  downloadDataset,
  mapTaskToPrompt,
  runSWEBenchTask,
  runSWEBenchSuite,
  loadCuratedSubset,
  CACHE_DIR,
};

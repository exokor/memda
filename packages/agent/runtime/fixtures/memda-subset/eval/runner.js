'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { scoreFromTraits } = require('./scorer');
const { detectTraits } = require('./benchmarks');

/**
 * Simplified benchmark runner.
 * Sets up a sandbox dir, runs a mock agent, scores the result.
 */

/**
 * Create a temporary sandbox directory.
 * @returns {string} path to sandbox
 */
function createSandbox() {
  const id = crypto.randomBytes(4).toString('hex');
  const dir = path.join(os.tmpdir(), `memda-eval-${id}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/**
 * Clean up sandbox directory.
 * @param {string} dir
 */
function cleanSandbox(dir) {
  if (dir && dir.startsWith(os.tmpdir())) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Run a single benchmark with a mock agent function.
 * @param {object} benchmark - { id, prompt, expectedTraits, difficulty }
 * @param {function} agentFn - async (prompt, sandboxDir) => string (response text)
 * @returns {object} { benchmarkId, response, detectedTraits, scores, sandboxDir }
 */
async function runBenchmark(benchmark, agentFn) {
  const sandbox = createSandbox();

  try {
    // Copy fixture files into sandbox if specified
    if (benchmark.fixtureDir && fs.existsSync(benchmark.fixtureDir)) {
      copyDir(benchmark.fixtureDir, sandbox);
    }

    // Run the mock agent
    const response = await agentFn(benchmark.prompt, sandbox);

    // Detect traits in the response
    const detectedTraits = detectTraits(response);

    // Score against expected traits
    const scores = scoreFromTraits(benchmark.expectedTraits || [], detectedTraits);

    return {
      benchmarkId: benchmark.id,
      response,
      detectedTraits,
      scores,
      sandboxDir: sandbox,
    };
  } finally {
    cleanSandbox(sandbox);
  }
}

/**
 * Run all benchmarks with a mock agent.
 * @param {object[]} benchmarks
 * @param {function} agentFn
 * @returns {object[]} results
 */
async function runAll(benchmarks, agentFn) {
  const results = [];
  for (const b of benchmarks) {
    const result = await runBenchmark(b, agentFn);
    results.push(result);
  }
  return results;
}

/**
 * Recursively copy a directory.
 */
function copyDir(src, dest) {
  const entries = fs.readdirSync(src, { withFileTypes: true });
  for (const entry of entries) {
    const srcPath = path.join(src, entry.name);
    const destPath = path.join(dest, entry.name);
    if (entry.isDirectory()) {
      fs.mkdirSync(destPath, { recursive: true });
      copyDir(srcPath, destPath);
    } else {
      fs.copyFileSync(srcPath, destPath);
    }
  }
}

module.exports = { runBenchmark, runAll, createSandbox, cleanSandbox };

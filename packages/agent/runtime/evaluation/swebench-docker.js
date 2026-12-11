'use strict';

/**
 * Docker container lifecycle management for SWE-bench tasks.
 *
 * Each task gets an isolated container with the target repo checked
 * out at the specified base commit. The agent's patch is applied
 * inside the container, then tests are run to determine pass/fail.
 */

const { execFile } = require('child_process');
const { promisify } = require('util');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const execFileAsync = promisify(execFile);

// Strict validation patterns for inputs interpolated into shell commands
const REPO_PATTERN = /^[\w.-]+\/[\w.-]+$/;
const COMMIT_PATTERN = /^[0-9a-f]{7,40}$/i;

const DOCKER_TIMEOUT = 5000;
const DEFAULT_RUN_TIMEOUT = 900_000; // 15 minutes

/**
 * Check whether Docker is installed and the daemon is running.
 */
async function isDockerAvailable() {
  try {
    await execFileAsync('docker', ['info'], { timeout: DOCKER_TIMEOUT });
    return true;
  } catch {
    return false;
  }
}

/**
 * Build a Docker container for the given repo at the given commit.
 *
 * Strategy: pull a Python base image, clone the repo, checkout the
 * commit, install dependencies, and return the container ID.
 *
 * @param {string} repo - GitHub repo in "owner/name" format (e.g. "django/django")
 * @param {string} baseCommit - Git commit SHA to check out
 * @returns {string} Container ID
 */
async function buildContainer(repo, baseCommit) {
  // Validate inputs to prevent shell injection
  if (!REPO_PATTERN.test(repo)) {
    throw new Error(`Invalid repo format: ${repo} (expected owner/name)`);
  }
  if (!COMMIT_PATTERN.test(baseCommit)) {
    throw new Error(`Invalid commit SHA: ${baseCommit}`);
  }

  const containerName = `swebench-${crypto.randomUUID().slice(0, 8)}`;

  // Create a container from python:3.11-slim, clone repo at commit
  const setupScript = [
    'apt-get update -qq && apt-get install -y -qq git > /dev/null 2>&1',
    `git clone --quiet https://github.com/${repo}.git /workspace`,
    `cd /workspace && git checkout ${baseCommit}`,
    'cd /workspace && if [ -f requirements.txt ]; then pip install -q -r requirements.txt; fi',
    'cd /workspace && if [ -f setup.py ]; then pip install -q -e .; fi',
    'cd /workspace && if [ -f pyproject.toml ]; then pip install -q -e . 2>/dev/null || true; fi',
  ].join(' && ');

  // Start a long-running container
  const { stdout: containerId } = await execFileAsync('docker', [
    'run', '-d',
    '--name', containerName,
    '--workdir', '/workspace',
    'python:3.11-slim',
    'bash', '-c', `${setupScript} && tail -f /dev/null`,
  ], { timeout: 300_000 }); // 5 min for clone + install

  const id = containerId.trim();

  // Wait for setup to complete by polling for the workspace dir
  let ready = false;
  for (let i = 0; i < 60; i++) {
    try {
      await execFileAsync('docker', [
        'exec', id, 'test', '-d', '/workspace/.git',
      ], { timeout: 5000 });
      ready = true;
      break;
    } catch {
      await new Promise(r => setTimeout(r, 5000));
    }
  }

  if (!ready) {
    await cleanup(id).catch(() => { /* expected: the error thrown on the next line — "container setup timed out" — is the diagnosis the caller needs; letting a `docker rm -f` rejection replace it would report a teardown failure for a container that never became usable. cleanup() already logs nothing and swallows its own docker error, so this tail only guards against the docker CLI vanishing mid-run. */ });
    throw new Error(`Container setup timed out for ${repo}@${baseCommit}`);
  }

  return id;
}

/**
 * Execute a command inside the container and return stdout/stderr.
 *
 * @param {string} containerId
 * @param {string} command - Shell command to run
 * @param {Object} opts
 * @param {number} opts.timeoutMs - Timeout in ms (default 15min)
 * @returns {{ stdout: string, stderr: string, exitCode: number }}
 */
async function runInContainer(containerId, command, { timeoutMs = DEFAULT_RUN_TIMEOUT } = {}) {
  try {
    const { stdout, stderr } = await execFileAsync('docker', [
      'exec', containerId, 'bash', '-c', command,
    ], { timeout: timeoutMs, maxBuffer: 10 * 1024 * 1024 });
    return { stdout, stderr, exitCode: 0 };
  } catch (err) {
    return {
      stdout: err.stdout || '',
      stderr: err.stderr || err.message,
      exitCode: err.code || 1,
    };
  }
}

/**
 * Apply a git patch inside the container.
 *
 * @param {string} containerId
 * @param {string} patch - Unified diff / git patch content
 */
async function applyPatch(containerId, patch) {
  // Write patch to a local temp file, then docker cp it in (avoids shell injection)
  const tmpFile = path.join(os.tmpdir(), `swebench-patch-${crypto.randomUUID().slice(0, 8)}.patch`);
  try {
    fs.writeFileSync(tmpFile, patch);
    await execFileAsync('docker', ['cp', tmpFile, `${containerId}:/tmp/agent.patch`], { timeout: 15_000 });
  } finally {
    try { fs.unlinkSync(tmpFile); } catch { /* expected: this finally deletes the local scratch
      copy of the patch after `docker cp` has taken it; unlinkSync throws ENOENT if the file was
      never written and EBUSY on a locked volume. Throwing would mask the writeFileSync/docker-cp
      error this finally is unwinding, and the leftover is `swebench-patch-<uuid8>` in os.tmpdir(),
      which collides with nothing and is reaped with the temp directory. */ }
  }

  const result = await runInContainer(containerId,
    'cd /workspace && git apply /tmp/agent.patch',
    { timeoutMs: 30_000 },
  );

  if (result.exitCode !== 0) {
    // Try with --3way as fallback
    const fallback = await runInContainer(containerId,
      'cd /workspace && git apply --3way /tmp/agent.patch',
      { timeoutMs: 30_000 },
    );
    if (fallback.exitCode !== 0) {
      throw new Error(`Failed to apply patch: ${fallback.stderr.slice(0, 500)}`);
    }
  }
}

/**
 * Run the test suite inside the container.
 *
 * @param {string} containerId
 * @param {string} testCommand - e.g. "python -m pytest --tb=short -q"
 * @returns {{ stdout: string, stderr: string, exitCode: number }}
 */
async function runTests(containerId, testCommand) {
  return runInContainer(containerId, `cd /workspace && ${testCommand}`, {
    timeoutMs: DEFAULT_RUN_TIMEOUT,
  });
}

/**
 * Stop and remove the container.
 *
 * @param {string} containerId
 */
async function cleanup(containerId) {
  try {
    await execFileAsync('docker', ['rm', '-f', containerId], { timeout: 15_000 });
  } catch {
    /* expected: `docker rm -f` throws when the container is already gone (the run crashed and
       docker reaped it) or the daemon is down. Every caller invokes cleanup() from a finally or
       an error path where a task verdict is already decided, so a teardown error must not
       replace it; a container that truly survives is visible to `docker ps -a`. */
  }
}

module.exports = {
  isDockerAvailable,
  buildContainer,
  runInContainer,
  applyPatch,
  runTests,
  cleanup,
};

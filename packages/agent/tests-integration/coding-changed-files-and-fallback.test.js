'use strict';

// Regression tests for two coding-orchestrator bugs surfaced while running the
// real Memda coding agent against a plain (non-git) folder:
//   Bug 1: runCliFallback dropped permissionMode → the spawned `claude` stayed in
//          ask-mode and wrote nothing even when the run was auto-approving.
//   Bug 2: changedFilesSince relied on `git status`, which throws in a non-git cwd,
//          so the agent's real writes silently reported as changedFiles: [].

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { sanitizedGitEnv } = require('../../../tools/git-test-env');
const { cloneWorld } = require('../tests/helpers/coding-world');

const orchestrator = require('../coding-orchestrator');
const agentRunners = require('../agent-runners');

function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

// CLI auto-fallback only
// fires for a LISTED CLI route.
function brainWithClaudeCliListed() {
  return {
    getDb: () => ({}),
    getModelRoutingPolicy: () => ({
      policy: { seeded_at: '2026-09-24T00:00:00.000Z' },
      routes: { effective: [{ provider_id: null, provider_type: 'claude-cli', runtime_type: 'claude-cli', enabled: true }] },
    }),
  };
}

function writeFile(dir, rel, content) {
  const full = path.join(dir, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, 'utf8');
  return full;
}

// Synchronous sleep so mtime/Date.now() boundaries are unambiguous, without spinning.
function sleepMs(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function git(cwd, args) {
  return execFileSync('git', args, { cwd, stdio: 'pipe', encoding: 'utf8', env: sanitizedGitEnv({
      ...process.env,
      GIT_AUTHOR_NAME: 'test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    }) });
}

test('Bug 2: change detection works in a NON-git working dir (mtime baseline)', async () => {
  const cwd = tmpDir('memda-changed-nongit-');
  try {
    // Pre-existing files written BEFORE the baseline must never be attributed to the run.
    writeFile(cwd, 'untouched.txt', 'keep me');
    writeFile(cwd, 'old.txt', 'before');
    sleepMs(5);

    const baseline = await orchestrator.captureChangedFilesBaseline(cwd);
    assert.equal(baseline.isGit, false);
    assert.equal(typeof baseline.startedAtMs, 'number');

    sleepMs(5);
    // The "agent" creates a new file, modifies an existing one, and drops noise we must skip.
    writeFile(cwd, 'src/new.js', 'console.log(1)');
    writeFile(cwd, 'old.txt', 'after');
    writeFile(cwd, 'node_modules/dep/index.js', 'module.exports = {}'); // must be skipped
    writeFile(cwd, '.DS_Store', 'junk'); // must be skipped

    const changed = await orchestrator.changedFilesSince(cwd, baseline);
    assert.ok(changed.includes('src/new.js'), `expected src/new.js in ${JSON.stringify(changed)}`);
    assert.ok(changed.includes('old.txt'), `expected modified old.txt in ${JSON.stringify(changed)}`);
    assert.ok(!changed.includes('untouched.txt'), 'untouched pre-existing file must be excluded');
    assert.ok(!changed.some((f) => f.startsWith('node_modules/')), 'node_modules must be skipped');
    assert.ok(!changed.includes('.DS_Store'), '.DS_Store must be skipped');
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('Bug 2: git working dir still isolates the run from pre-existing dirty files', async () => {
  const world = cloneWorld({ files: { 'tracked.txt': 'v1' }, dirty: { 'tracked.txt': 'v2-dirty' } });
  const cwd = world.dir;
  try {
    // A pre-existing uncommitted edit — present BEFORE the baseline.
    const baseline = await orchestrator.captureChangedFilesBaseline(cwd);
    assert.equal(baseline.isGit, true);

    // The "agent" adds a brand-new file.
    writeFile(cwd, 'added.txt', 'new');
    const changed = await orchestrator.changedFilesSince(cwd, baseline);
    assert.ok(changed.includes('added.txt'), 'new file should be detected');
    assert.ok(!changed.includes('tracked.txt'), 'pre-existing dirty file must NOT be attributed to the run');
  } finally {
    world.cleanup();
  }
});

test('Bug 2: legacy Set baseline (git paths) keeps working', async () => {
  const world = cloneWorld({ files: { 'a.txt': 'a' }, dirty: { 'b.txt': 'b' } });
  const cwd = world.dir;
  try {
    // Old-style baseline: a bare Set of already-dirty paths.
    const changed = await orchestrator.changedFilesSince(cwd, new Set());
    assert.ok(changed.includes('b.txt'));
  } finally {
    world.cleanup();
  }
});

test('Bug 2: collectFilesModifiedSince is bounded by maxResults', async () => {
  const cwd = tmpDir('memda-changed-cap-');
  try {
    const since = Date.now();
    sleepMs(5);
    for (let i = 0; i < 12; i++) writeFile(cwd, `f${i}.txt`, String(i));
    const capped = await orchestrator.collectFilesModifiedSince(cwd, since, { maxResults: 5 });
    assert.equal(capped.length, 5, 'result count must be capped');
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('final review diff includes tracked, staged, and untracked agent-owned files', async () => {
  const world = cloneWorld({ files: { 'tracked.txt': 'before\n', 'staged.txt': 'before\n' } });
  const cwd = world.dir;
  try {
    writeFile(cwd, 'tracked.txt', 'after\n');
    writeFile(cwd, 'staged.txt', 'after staged\n');
    git(cwd, ['add', 'staged.txt']);
    writeFile(cwd, 'created.txt', 'brand new\n');

    const diff = await orchestrator.getGitDiffForFiles(cwd, ['tracked.txt', 'staged.txt', 'created.txt']);
    assert.match(diff, /tracked\.txt/);
    assert.match(diff, /staged\.txt/);
    assert.match(diff, /created\.txt/);
    assert.match(diff, /brand new/);
  } finally {
    world.cleanup();
  }
});

test('Bug 1: CLI fallback forwards bypassPermissions + maxTurns when auto-approving', async () => {
  const cwd = tmpDir('memda-fallback-allow-');
  const oldDataDir = process.env.MEMDA_DATA_DIR;
  process.env.MEMDA_DATA_DIR = path.join(cwd, '.memda-data');
  const originalRunAgentTask = agentRunners.runAgentTask;
  let captured = null;
  agentRunners.runAgentTask = async (runnerId, options) => {
    captured = { runnerId, options };
    return { success: true, output: 'ok', exitCode: 0, changedFiles: [] };
  };
  try {
    // A provider that cannot do tool calls forces the runtime down the CLI-fallback path.
    await orchestrator.runAgentLoop('Create a file.', {
      cwd,
      provider: { type: 'fake-notools', capabilities: { tools: false } },
      model: 'fake-notools',
      mode: 'build',
      maxTurns: 9,
      headless: true,
      headlessPolicy: 'allow',
      allowCliFallback: true,
      persistTranscript: false,
      brain: brainWithClaudeCliListed(),
    });
    assert.ok(captured, 'CLI fallback should have invoked the runner');
    assert.equal(captured.options.permissionMode, 'bypassPermissions');
    assert.equal(captured.options.maxTurns, 9);
  } finally {
    agentRunners.runAgentTask = originalRunAgentTask;
    process.env.MEMDA_DATA_DIR = oldDataDir;
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('Bug 1: CLI fallback does NOT bypass permissions when the policy rejects', async () => {
  const cwd = tmpDir('memda-fallback-reject-');
  const oldDataDir = process.env.MEMDA_DATA_DIR;
  process.env.MEMDA_DATA_DIR = path.join(cwd, '.memda-data');
  const originalRunAgentTask = agentRunners.runAgentTask;
  let captured = null;
  agentRunners.runAgentTask = async (runnerId, options) => {
    captured = { runnerId, options };
    return { success: true, output: 'ok', exitCode: 0, changedFiles: [] };
  };
  try {
    await orchestrator.runAgentLoop('Create a file.', {
      cwd,
      provider: { type: 'fake-notools', capabilities: { tools: false } },
      model: 'fake-notools',
      mode: 'build',
      headless: true,
      headlessPolicy: 'reject',
      allowCliFallback: true,
      persistTranscript: false,
      brain: brainWithClaudeCliListed(),
    });
    assert.ok(captured, 'CLI fallback should have invoked the runner');
    assert.equal(captured.options.permissionMode, undefined, 'ask-mode must be preserved');
  } finally {
    agentRunners.runAgentTask = originalRunAgentTask;
    process.env.MEMDA_DATA_DIR = oldDataDir;
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('selected codex-cli provider delegates to the Codex runner without an opt-in env flag', async () => {
  const cwd = tmpDir('memda-selected-codex-cli-');
  const oldDataDir = process.env.MEMDA_DATA_DIR;
  const oldUseCli = process.env.MEMDA_CODING_USE_CLI;
  process.env.MEMDA_DATA_DIR = path.join(cwd, '.memda-data');
  delete process.env.MEMDA_CODING_USE_CLI;
  const originalRunAgentTask = agentRunners.runAgentTask;
  let captured = null;
  agentRunners.runAgentTask = async (runnerId, options) => {
    captured = { runnerId, options };
    return { success: true, output: 'Codex inspected the project.', exitCode: 0, changedFiles: [] };
  };
  try {
    const result = await orchestrator.runAgentLoop('list the project js files', {
      cwd,
      provider: { type: 'codex-cli', capabilities: { tools: false } },
      model: 'gpt-5.6-sol',
      mode: 'build',
      providerPinned: true,
      modelPinned: true,
      persistTranscript: false,
    });
    assert.equal(result.success, true);
    assert.equal(result.output, 'Codex inspected the project.');
    assert.equal(captured?.runnerId, 'codex');
    assert.equal(captured?.options.model, 'gpt-5.6-sol');
  } finally {
    agentRunners.runAgentTask = originalRunAgentTask;
    process.env.MEMDA_DATA_DIR = oldDataDir;
    if (oldUseCli == null) delete process.env.MEMDA_CODING_USE_CLI;
    else process.env.MEMDA_CODING_USE_CLI = oldUseCli;
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

// ─────────────────────────────────────────────────────────────────────────────────────────────────
// Observation honesty: inside a bwrap sandbox git leaves an EMPTY
// .git/commondir + .git/gitdir + config.worktree, so `git status --porcelain` exits 128. Swallowing that
// into an empty Set made the finalization scan report `changedFiles: []` while the tool log showed the
// writes — a false clean. These tests inject the failure and pin the fallback contract; they make no claim
// about the sandbox metadata itself.
// ─────────────────────────────────────────────────────────────────────────────────────────────────
const workspaceChangeBaseline = require('../coding/workspace-change-baseline');

const FIXED_BASELINE_MS = 1_700_000_000_000; // fixed clock: no wall-time boundary to race

test('finalization honesty: a failed status read is NOT an empty clean — the baseline is the mtime kind', async () => {
  const walkCalls = [];
  const baselineApi = workspaceChangeBaseline.createWorkspaceChangeBaseline({
    isGitRepository: async () => true, // git IS a repo; the status read is what fails
    getGitChangedFiles: async () => workspaceChangeBaseline.unavailableChangedFiles(),
    collectFilesModifiedSince: async (cwd, sinceMs) => {
      walkCalls.push({ cwd, sinceMs });
      return ['src/new-artifact.js'];
    },
    now: () => FIXED_BASELINE_MS,
  });

  const baseline = await baselineApi.captureChangedFilesBaseline('/repo');
  assert.equal(baseline.isGit, false, 'a failed status read must never produce a git baseline (its delta could only be empty)');
  assert.equal(baseline.gitStatusUnavailable, true, 'the baseline records WHY it fell back to mtime');
  assert.equal(baseline.startedAtMs, FIXED_BASELINE_MS, 'the window starts when the baseline was REQUESTED, before git is asked');
  assert.deepEqual(walkCalls, [], 'capturing a baseline must not walk the tree');

  const changed = await baselineApi.changedFilesSince('/repo', baseline);
  assert.deepEqual(changed, ['src/new-artifact.js'], 'the run\'s own artifact is reported, not []');
  assert.notEqual(changed.length, 0, 'a failed observation is never reported as nothing changed');
  assert.deepEqual(walkCalls, [{ cwd: '/repo', sinceMs: FIXED_BASELINE_MS }], 'the fallback walk is anchored at the same baseline instant');
});

test('finalization honesty: a status failure AFTER a good baseline falls back to mtime and keeps pre-existing dirty files out', async () => {
  const walkCalls = [];
  let statusCall = 0;
  const baselineApi = workspaceChangeBaseline.createWorkspaceChangeBaseline({
    isGitRepository: async () => true,
    getGitChangedFiles: async () => {
      statusCall += 1;
      // First read: the real pre-existing dirty set. Second read: the sandbox broke git mid-run.
      return statusCall === 1 ? new Set(['preexisting-dirty.txt']) : workspaceChangeBaseline.unavailableChangedFiles();
    },
    collectFilesModifiedSince: async (cwd, sinceMs) => {
      walkCalls.push({ cwd, sinceMs });
      return ['preexisting-dirty.txt', 'src/new-artifact.js'];
    },
    now: () => FIXED_BASELINE_MS,
  });

  const baseline = await baselineApi.captureChangedFilesBaseline('/repo');
  assert.equal(baseline.isGit, true, 'a readable status gives the ordinary git baseline');
  assert.deepEqual([...baseline.dirty], ['preexisting-dirty.txt']);

  const changed = await baselineApi.changedFilesSince('/repo', baseline);
  assert.deepEqual(changed, ['src/new-artifact.js'], 'the new artifact survives the failed read; the pre-existing dirty file stays excluded');
  assert.deepEqual(walkCalls, [{ cwd: '/repo', sinceMs: FIXED_BASELINE_MS }], 'the fallback uses the SAME baseline instant');
});

test('finalization honesty: valid git still answers from status alone, and the unavailable marker is invisible to Set callers', async () => {
  let walks = 0;
  let statusReads = 0;
  const baselineApi = workspaceChangeBaseline.createWorkspaceChangeBaseline({
    isGitRepository: async () => true,
    // First read = what was already dirty when the baseline was taken; the second read ALSO sees the file
    // the run added, which is the only thing the delta may report.
    getGitChangedFiles: async () => {
      statusReads += 1;
      return statusReads === 1
        ? new Set(['preexisting-dirty.txt'])
        : new Set(['preexisting-dirty.txt', 'added.txt']);
    },
    collectFilesModifiedSince: async () => { walks += 1; return ['should-not-be-used.js']; },
    now: () => FIXED_BASELINE_MS,
  });

  const baseline = await baselineApi.captureChangedFilesBaseline('/repo');
  assert.equal(baseline.isGit, true);
  assert.deepEqual([...baseline.dirty], ['preexisting-dirty.txt'], 'the baseline records the path that was ALREADY dirty');
  const changed = await baselineApi.changedFilesSince('/repo', baseline);
  assert.deepEqual(changed, ['added.txt'], 'only the path that became dirty after the baseline is the run\'s change');
  assert.equal(statusReads, 2, 'the git path reads status before and after — it never falls back to mtime');
  assert.equal(walks, 0, 'no mtime walk when git answers');

  // Legacy callers (a bare Set of already-dirty paths) keep their behaviour.
  const legacy = await workspaceChangeBaseline.createWorkspaceChangeBaseline({
    isGitRepository: async () => true,
    getGitChangedFiles: async () => new Set(['preexisting-dirty.txt', 'added.txt']),
    collectFilesModifiedSince: async () => { walks += 1; return []; },
    now: () => FIXED_BASELINE_MS,
  }).changedFilesSince('/repo', new Set(['preexisting-dirty.txt']));
  assert.deepEqual(legacy, ['added.txt']);
  assert.equal(walks, 0, 'the legacy path stays git-only');

  // The marker itself: present on a failed read, and invisible to every ordinary Set reading.
  const failed = workspaceChangeBaseline.unavailableChangedFiles(['a.txt']);
  assert.equal(workspaceChangeBaseline.isChangedFilesUnavailable(failed), true);
  assert.equal(failed.unavailable, true, 'the flag is readable by name');
  assert.deepEqual(Object.keys(failed), [], 'the flag is NON-ENUMERABLE, so existing Set callers cannot see it');
  assert.equal(JSON.stringify(failed), '{}');
  assert.equal([...failed].length, 1, 'contents still read as a Set');
  assert.equal(failed.size, 1);
  assert.equal(workspaceChangeBaseline.isChangedFilesUnavailable(new Set(['a.txt'])), false, 'a good read is never mistaken for a failure');
});

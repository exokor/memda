'use strict';
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { execFileSync, execFile } = require('child_process');
const { promisify } = require('util');
const execFileAsync = promisify(execFile);
const { decorateBenchmarkResult, DEFAULT_SCORER_VERSION } = require('./manifest');
const { testCommandAllowed } = require('./allowed-test-commands');
const { brainWrite } = require('../../loops/brain-write');
const { resolveTestRun, resolveProjectFixture } = require('./case-test-runner');
const { restoreFixtureMetadata } = require('./fixture-assets');
const { createArtifactTranscript, exportBenchmarkArtifacts } = require('./meta-harness/trace-exporter');
const { computeHarnessIdentity } = require('./harness-identity');
const { strFlag } = require('../../lib/env-flags');
const { homeDir } = require('@memda/shared/platform/fs-path.js');

const DEFAULT_TIMEOUT_MS = 600_000; // 10 minutes — coding agents can take long
// Public synthetic fixture authority is packages/agent/runtime/fixtures, the
// sibling directory of this module.
const FIXTURES_DIR = path.join(__dirname, '..', 'fixtures');

/**
 * Resolve the effective per-benchmark turn budget. agentOptions.maxTurns may
 * only LOWER the benchmark's expectation (a ceiling), never raise it, so a
 * smaller cap for slow local-model runs can't inflate a benchmark's own limit.
 */
function resolveBenchmarkMaxTurns(expectations = {}, agentOptions = {}) {
  const base = expectations.maxTurns || 20;
  const cap = Number(agentOptions.maxTurns);
  return Number.isFinite(cap) && cap > 0 ? Math.min(base, cap) : base;
}

// Per-turn wall-clock allowance backing the agent-loop budget (maxTurns × this).
// Defaults to 30s/turn (tuned for fast cloud models); slow local models need a
// larger value or the budget aborts mid-turn. agentOptions.perTurnTimeoutMs > 0
// overrides it.
const DEFAULT_PER_TURN_TIMEOUT_MS = 30000;
function resolvePerTurnTimeoutMs(agentOptions = {}) {
  const v = Number(agentOptions.perTurnTimeoutMs);
  return Number.isFinite(v) && v > 0 ? v : DEFAULT_PER_TURN_TIMEOUT_MS;
}

let _estimateProviderCost;
function getEstimateProviderCost() {
  if (!_estimateProviderCost) {
    try {
      _estimateProviderCost = require('./head-to-head').estimateProviderCost;
    } catch { _estimateProviderCost = () => 0; }
  }
  return _estimateProviderCost;
}

/**
 * Set up a sandboxed project from a fixture.
 * Copies fixture to temp dir, initializes git.
 *
 * `projectFixture` resolves through case-test-runner.js's ONE resolver:
 * a v2 `{ kind, id }` object resolves under the fixture root
 * (`opts.fixtureRoot` > env MEMDA_BENCH_FIXTURE_ROOT > default
 * ~/.memda/bench-fixtures — generated suites, e.g. the own-history suite, keep
 * their workspaces OUTSIDE the repo: each is a full source checkout, so
 * storing them under the repo fixture root put ~19 MB apiece into git, made
 * `npm run lint` scan them as repo source, and would have made
 * tests/run-hermetic.js collect their test files into the known-failures
 * gate); a relative string resolves under runtime/fixtures/<name> (the
 * public fixture authority moved with this module — same contents);
 * an absolute string (v1 legacy) is refused rather than silently trusted. A
 * refused fixture throws a typed error (`err.refused`/`err.reason`) instead
 * of a generic "not found" — callers surface it as a structured refusal,
 * never a silent zero-tests result.
 */
function setupSandbox(fixtureName, opts = {}) {
  const resolved = resolveProjectFixture(fixtureName, opts);
  if (resolved.refused) {
    const err = new Error(resolved.detail);
    err.refused = true;
    err.reason = resolved.reason;
    throw err;
  }
  const fixtureDir = resolved.dir;

  const sandboxRoot = strFlag('MEMDA_BENCH_SANDBOX_ROOT', '') ||
    path.join(homeDir(), '.memda', 'bench-sandbox');
  const tmpDir = path.join(sandboxRoot, `bench-${crypto.randomUUID().slice(0, 8)}`);
  try {
    fs.mkdirSync(tmpDir, { recursive: true });
  } catch (err) {
    if (strFlag('MEMDA_BENCH_SANDBOX_ROOT', '') || err?.code !== 'EPERM') throw err;
    const fallbackDir = path.join(os.tmpdir(), 'memda-bench-sandbox', `bench-${crypto.randomUUID().slice(0, 8)}`);
    fs.mkdirSync(fallbackDir, { recursive: true });
    return initializeSandbox(fixtureDir, fallbackDir);
  }

  return initializeSandbox(fixtureDir, tmpDir);
}

function initializeSandbox(fixtureDir, tmpDir) {
  try {
    // Copy fixture files recursively
    copyDirSync(fixtureDir, tmpDir);

    // Npm cannot carry a `.gitignore` (verified: directory inclusion, an exact
    // nested file entry and an explicit glob all omit it), so the reviewed public fixtures
    // transport their ignore files as `gitignore`. Restore the name HERE - after the copy and
    // before git init/add/commit - so the sandbox's admission rules are the reviewed ones and the
    // transport name can never be reported as an agent-created file. A custom/external fixture
    // source is a no-op; the reviewed source is never modified.
    restoreFixtureMetadata(fixtureDir, tmpDir);
  } catch (err) {
    // The sandbox exists only because this call created it, so a failed copy or a refused
    // restoration removes it rather than leaving a half-materialized project behind. The SOURCE
    // fixture is never a cleanup target.
    cleanupSandbox(tmpDir);
    throw err;
  }

  // Init git
  try {
    execFileSync('git', ['init'], { cwd: tmpDir, stdio: 'pipe' });
    execFileSync('git', ['add', '.'], { cwd: tmpDir, stdio: 'pipe' });
    execFileSync('git', ['commit', '-m', 'Initial fixture'], { cwd: tmpDir, stdio: 'pipe', env: { ...process.env, GIT_AUTHOR_NAME: 'test', GIT_AUTHOR_EMAIL: 'test@test.com', GIT_COMMITTER_NAME: 'test', GIT_COMMITTER_EMAIL: 'test@test.com' } });
  } catch (e) {
    // REPORT: without a git repo in the sandbox, getModifiedFiles() below returns []
    // and every fileChanges-based score silently reads as "the agent edited nothing".
    // Surface it so a zero file-change score can be told apart from a broken sandbox.
    console.warn(`[bench] sandbox git init failed in ${tmpDir} — file-change scoring will see no diff: ${e.message}`);
  }

  return tmpDir;
}

function copyDirSync(src, dest) {
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const srcPath = path.join(src, entry.name);
    const destPath = path.join(dest, entry.name);
    // A fixture must never carry runner scaffolding. A leftover node_modules
    // SYMLINK (linked in to run a case's tests) made this plain copy throw
    // `ENOTSUP: operation not supported on socket` when it walked into the real
    // node_modules and hit a socket file — the whole case then failed admission
    // for a reason that had nothing to do with the case. Symlinks are skipped,
    // not dereferenced.
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) {
      copyDirSync(srcPath, destPath);
    } else {
      fs.copyFileSync(srcPath, destPath);
    }
  }
}

function cleanupSandbox(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch { /* expected: fs.rmSync of a per-case sandbox under os.tmpdir() — callers invoke this from a finally after the case is already scored, so throwing would turn "temp dir would not delete" into a lost benchmark result. The path is UUID-unique (`bench-<uuid8>` under the sandbox root), so a survivor collides with nothing and eval/reap-sandboxes.js collects it on the next pass. */ }
}

/**
 * Run a single agent benchmark.
 * @param {object} benchmark - Benchmark entry with agentExpectations
 * @param {object} options - { runAgentLoop, brain, timeoutMs, provider, model }
 * @returns {Promise<object>} Result with scores and metadata
 */
async function runAgentBenchmark(benchmark, options = {}) {
  const maxAttempts = options.retryHarnessFailures === false
    ? 1
    : Math.max(1, options.maxHarnessAttempts || 2);
  const started = Date.now();
  const previousErrors = [];
  let lastResult = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    lastResult = await runAgentBenchmarkAttempt(benchmark, { ...options, _attempt: attempt });
    lastResult.attempts = attempt;
    if (attempt > 1) {
      lastResult.latencyMs = Date.now() - started;
      lastResult.previousErrors = previousErrors.slice();
    }
    if (!shouldRetryAgentBenchmarkResult(lastResult, attempt, maxAttempts)) return lastResult;
    previousErrors.push(lastResult.error || 'retryable harness failure');
  }
  if (lastResult) {
    lastResult.latencyMs = Date.now() - started;
    lastResult.previousErrors = previousErrors.slice();
  }
  return lastResult;
}

/**
 * Hard-zero floor: prevent runs that didn't actually do anything from
 * scoring above 0. Without these gates, an agent that hits a 401 / makes
 * zero tool calls / leaves tests broken still landed at composite ≈ 0.4
 * through process-metric weights (turnEconomy, errorHandling, costEfficiency).
 * That inflated past failure-investigation thresholds and reported FAIL as
 * PASS. Cap explicitly here.
 *
 * Shared by the single-turn and multi-turn call sites, which historically
 * evaluated `_zeroReason` precedence in a different order (single-turn
 * checks testRegression before noEffort; multi-turn checks noEffort before
 * testRegression). `noEffortBeforeTestRegression` preserves that per-site
 * distinction exactly so this refactor changes no observable behaviour.
 *
 * @returns {object} score, unmodified if none of the gates fire, otherwise
 *   `{ composite: 0, dimensions: { ...score.dimensions, _zeroed: true, _zeroReason } }`
 */
function applyHardZeroFloor({
  score,
  hadError,
  noEffort,
  testRegression,
  missingExpectedWork = false,
  attemptedFileChange = false,
  actualFileChanges = [],
  noEffortBeforeTestRegression = false,
} = {}) {
  if (!(hadError || noEffort || testRegression)) return score;

  let zeroReason;
  if (hadError) {
    zeroReason = 'error';
  } else if (noEffortBeforeTestRegression && noEffort) {
    zeroReason = 'no_effort';
  } else if (testRegression) {
    zeroReason = 'tests_failed';
  } else if (missingExpectedWork) {
    zeroReason = (attemptedFileChange || actualFileChanges.length > 0)
      ? 'missing_expected_changes'
      : 'no_file_changes';
  } else {
    zeroReason = 'no_effort';
  }

  return {
    composite: 0,
    dimensions: { ...(score.dimensions || {}), _zeroed: true, _zeroReason: zeroReason },
  };
}

/**
 * Cross-check the agent's own success claim against the evidence the
 * harness already collected (actual file changes, test outcome). Pure and
 * observational only: it records a disagreement, it never acts on one — it
 * must never influence `validatedSuccess`, the hard-zero floor, or any score.
 *
 * - 'false_success' — agent claimed success but there is no evidence of work:
 *   no files changed, or the test command explicitly failed.
 * - 'false_failure' — agent claimed failure but the evidence says it worked:
 *   files changed AND the test command explicitly passed.
 * - 'agree' — everything else, including the genuinely ambiguous case where
 *   there is no test command (testsPassed === null) and files did change.
 *
 * @param {{agentClaimedSuccess: boolean, actualFileChanges?: Array, testsPassed?: boolean|null}} args
 * @returns {'agree'|'false_success'|'false_failure'}
 */
function computeVerdictDiffAgreement({ agentClaimedSuccess, actualFileChanges = [], testsPassed = null }) {
  const hasFileChanges = Array.isArray(actualFileChanges) && actualFileChanges.length > 0;
  if (agentClaimedSuccess && (!hasFileChanges || testsPassed === false)) return 'false_success';
  if (!agentClaimedSuccess && hasFileChanges && testsPassed === true) return 'false_failure';
  return 'agree';
}

async function runAgentBenchmarkAttempt(benchmark, options = {}) {
  const { runAgentLoop, timeoutMs = DEFAULT_TIMEOUT_MS, provider, model, artifactDir, agentOptions = {} } = options;
  if (!runAgentLoop) throw new Error('runAgentLoop function is required');

  const expectations = benchmark.agentExpectations || {};
  // v2 cases carry projectFixture only at the top level (an object); v1/
  // non-own-history cases still carry it (redundantly) in agentExpectations
  // too — top level wins, agentExpectations is the fallback.
  const fixtureName = benchmark.projectFixture || expectations.projectFixture || 'express-basic';
  const testRuntime = benchmark.testRuntime || {};

  let sandboxDir;
  let artifactContext = null;
  let exportedArtifact = null;
  const startTime = Date.now();
  const startedAt = new Date(startTime).toISOString();

  try {
    sandboxDir = setupSandbox(fixtureName, { fixtureRoot: options.fixtureRoot });
    if (artifactDir) {
      artifactContext = createArtifactTranscript({
        artifactDir,
        cwd: sandboxDir,
        label: String(benchmark.prompt || '').slice(0, 160),
        modelId: model || '',
        modelProvider: provider?.type || String(provider || ''),
      });
    }

    // Count tests before agent run. Resolved ONCE and reused after the run, so
    // the before/after counts can never come from differently-resolved commands.
    const testRun = resolveTestRun({ sandboxDir, testCommand: expectations.testCommand, testRuntime });
    if (expectations.testCommand && !testRun.runnable) {
      // REPORT: a refused test command means this case cannot be scored on
      // outcome. Silence here is what let all 30 own-history cases report null counts.
      console.warn(`[bench] ${benchmark.id}: tests not run — ${testRun.reason}`);
    }
    let testsBefore = null;
    let totalTests = null;
    if (testRun.runnable) {
      const testCounts = countTests(testRun.cwd, testRun.command);
      testsBefore = testCounts.passed;
      totalTests = testCounts.total;
    }

    // Run the agent loop with hard timeout safety net. agentOptions.maxTurns may
    // cap (never raise) the benchmark's expectation — useful for slow local
    // models so a long loop can't accumulate context past the per-call budget.
    const maxTurns = resolveBenchmarkMaxTurns(expectations, agentOptions);
    const turnBudgetTimeout = maxTurns * resolvePerTurnTimeoutMs(agentOptions);
    const effectiveTimeout = Math.min(timeoutMs || turnBudgetTimeout, turnBudgetTimeout);
    const agentPromise = runAgentLoop(benchmark.prompt, {
      ...agentOptions,
      cwd: sandboxDir,
      timeoutMs: effectiveTimeout,
      maxTurns,
      provider,
      model,
      mode: 'build',
      benchmark: true,
      headless: true,
      // No explicit headlessPolicy: let the orchestrator's benchmark default
      // apply, which is 'rules' unless MEMDA_BENCH_PERMISSION_RULES=0. Pinning
      // 'allow' here would override the rules the benchmark exists to exercise —
      // an explicit ASK rule would be silently auto-approved and no case could
      // ever observe it.
      permissionTimeoutMs: 0,
      persistTranscript: artifactContext ? true : false,
      transcript: artifactContext?.transcript || null,
    });
    let timeoutHandle;
    const timeoutPromise = new Promise((_, reject) => {
      timeoutHandle = setTimeout(() => reject(new Error('Hard timeout exceeded')), effectiveTimeout + 60000); // +1min grace
      if (typeof timeoutHandle.unref === 'function') timeoutHandle.unref();
    });
    const result = await Promise.race([agentPromise, timeoutPromise]);
    if (timeoutHandle) clearTimeout(timeoutHandle);

    const latencyMs = Date.now() - startTime;

    // Estimate cost from LLM usage
    const usage = result.usage || {};
    const estimateCost = getEstimateProviderCost();
    const costDollars = estimateCost(usage, provider?.type || provider || 'anthropic', model);

    // Collect actual results
    const actualToolCalls = extractToolCalls(result);
    const toolCallDetails = extractToolCallDetails(result);
    const actualFileChanges = await getModifiedFiles(sandboxDir);
    const externalRunnerId = result.runnerId || result.fallback?.runnerId || null;
    const externalRunnerWork = Boolean(externalRunnerId && actualFileChanges.length > 0);
    const actualTurns = (result.log || []).length || actualToolCalls.length || (externalRunnerId ? 1 : 0);

    // Run test command if specified (validate against allowlist)
    let testsPassed = null;
    let testsAfter = null;
    if (testRun.runnable) {
      try {
        execFileSync('sh', ['-c', testRun.command], {
          cwd: testRun.cwd,
          timeout: 30000,
          stdio: 'pipe',
        });
        testsPassed = true;
      } catch {
        // HANDLE: a nonzero exit is a real "tests failed" signal, not an error to hide.
        testsPassed = false;
      }
      // Count tests after agent run
      const afterCounts = countTests(testRun.cwd, testRun.command);
      testsAfter = afterCounts.passed;
      if (totalTests === null) totalTests = afterCounts.total;
    }

    const inputTokens = usage.inputTokens ?? usage.input ?? 0;
    const expectedFileChanges = expectations.expectedFileChanges || [];
    const changedExpectedFile = expectedFileChanges.length === 0 ||
      expectedFileChanges.some((expected) => actualFileChanges.includes(expected));
    const missingExpectedWork = !changedExpectedFile;
    const attemptedFileChange = actualToolCalls.some((call) => {
      const name = typeof call === 'string' ? call : call?.name;
      return /edit|write|patch|create|delete|modify/i.test(String(name || ''));
    });
    const testRegression = (expectations.testCommand && testsPassed === false);
    const rawError = result.stderr || result.error || null;
    const validatedByTests = Boolean(
      expectations.testCommand &&
      testsPassed === true &&
      actualFileChanges.length > 0
    );
    const fatalError = rawError && !validatedByTests ? rawError : null;
    const noEffort = (actualToolCalls.length === 0 && !externalRunnerWork) ||
      (inputTokens === 0 && !externalRunnerWork) ||
      missingExpectedWork;
    const hadError = !!fatalError;
    const validatedSuccess = Boolean(result.success || validatedByTests || externalRunnerWork) && !hadError && !noEffort && !testRegression;

    // Score the result
    let score = scoreAgentResult(benchmark, {
      actualToolCalls,
      actualFileChanges,
      actualTurns,
      testsPassed,
      output: result.output || '',
      success: validatedSuccess,
      sandboxDir,
      costDollars,
      testsBefore,
      testsAfter,
      totalTests,
      toolCallDetails,
    });

    score = applyHardZeroFloor({
      score,
      hadError,
      noEffort,
      testRegression,
      missingExpectedWork,
      attemptedFileChange,
      actualFileChanges,
    });

    const finalResult = {
      benchmarkId: benchmark.id,
      success: validatedSuccess,
      score,
      latencyMs,
      actualToolCalls,
      actualFileChanges,
      actualTurns,
      testsPassed,
      costDollars,
      testsBefore,
      testsAfter,
      totalTests,
      inputTokens: usage.inputTokens ?? usage.input ?? null,
      outputTokens: usage.outputTokens ?? usage.output ?? null,
      dimensionsJson: JSON.stringify(score.dimensions || {}),
      output: (result.output || '').slice(0, 2000),
      error: fatalError,
      // Observational only; never feeds back into validatedSuccess/score.
      verdictDiffAgreement: computeVerdictDiffAgreement({
        agentClaimedSuccess: Boolean(result.success),
        actualFileChanges,
        testsPassed,
      }),
      // Additive, opt-in passthrough for callers (e.g. eval/run-campaign.js)
      // that need to inspect the sandbox/raw log after the fact — never read
      // by this module itself, so it changes no scoring/control flow.
      sandboxDir,
      rawLog: result.log || null,
      // Determinism envelope: the resolved provider/model actually used
      // (may differ from a caller's pin if e.g. difficulty routing applied),
      // and the CLI-auto-fallback marker (coding-orchestrator.js's
      // runCliFallback sets result.fallback). Never read by this module
      // itself — purely a passthrough for eval/run-campaign.js to record
      // pin mismatches without a second exporter.
      resolvedProvider: result.provider || null,
      resolvedModel: result.model || null,
      fallback: result.fallback || null,
    };
    if (artifactDir) {
      exportedArtifact = exportBenchmarkArtifacts({
        artifactDir,
        sandboxDir,
        benchmark,
        result: { ...finalResult, sessionId: result.sessionId || null, rawResult: result },
        artifactContext,
        startedAt,
      });
      finalResult.artifactPath = exportedArtifact.artifactDir;
      finalResult.transcriptPath = exportedArtifact.transcriptPath;
    }
    return finalResult;
  } catch (err) {
    const errorResult = {
      benchmarkId: benchmark.id,
      success: false,
      score: { composite: 0, dimensions: {} },
      latencyMs: Date.now() - startTime,
      error: err.message,
      // Typed refusal: a fixture or dependency set unavailable on this
      // machine is NOT "the agent failed" — it's "this case cannot run
      // here". Never collapse it into the same shape as a real failure
      // silently; downstream aggregation can filter refusals out.
      refused: Boolean(err.refused),
      refusalReason: err.refused ? err.reason : undefined,
      // See the success-path comment above — additive, opt-in passthrough.
      sandboxDir,
    };
    if (artifactDir && sandboxDir) {
      exportedArtifact = exportBenchmarkArtifacts({
        artifactDir,
        sandboxDir,
        benchmark,
        result: errorResult,
        artifactContext,
        startedAt,
      });
      errorResult.artifactPath = exportedArtifact.artifactDir;
      errorResult.transcriptPath = exportedArtifact.transcriptPath;
    }
    return errorResult;
  } finally {
    // keepSandbox: false (default) preserves the exact prior behaviour —
    // always clean up. Opt-in only, for callers (run-campaign.js) that need
    // to inspect/retain the sandbox after a void trial (missing artifacts).
    if (sandboxDir && !options.keepSandbox) cleanupSandbox(sandboxDir);
  }
}

function shouldRetryAgentBenchmarkResult(result, attempt, maxAttempts) {
  if (!result || result.success || attempt >= maxAttempts) return false;
  return isRetryableHarnessFailure(result.error);
}

function isRetryableHarnessFailure(error) {
  const text = String(error || '');
  return /operation was aborted|AbortError|Hard timeout exceeded|modified since last read|edit-conflict|edit_file no-op|Command failed: SIGTERM|timed out/i.test(text);
}

function extractToolCalls(result) {
  // Extract tool call names from agent result
  if (result.toolCalls) return result.toolCalls.map(t => t.name || t);
  if (result.log) {
    const calls = [];
    for (const entry of result.log) {
      if (entry.toolCalls) {
        for (const tc of entry.toolCalls) {
          calls.push(tc.name || tc);
        }
      } else if (entry.toolCall) {
        calls.push(entry.toolCall.name || entry.toolCall);
      }
    }
    return calls;
  }
  return [];
}

async function getModifiedFiles(dir) {
  try {
    const { stdout } = await execFileAsync('git', ['diff', '--name-only', 'HEAD'], { cwd: dir });
    const untracked = (await execFileAsync('git', ['ls-files', '--others', '--exclude-standard'], { cwd: dir })).stdout;
    return [...stdout.trim().split('\n'), ...untracked.trim().split('\n')].filter(Boolean);
  } catch {
    return [];
  }
}

/**
 * Score an agent's performance across multiple dimensions.
 * Delegates to agent-scorer.js for consistent scoring across benchmarks and sessions.
 */
function scoreAgentResult(benchmark, actual) {
  const expectations = benchmark.agentExpectations || {};
  const { computeAgentScore } = require('./agent-scorer');

  return computeAgentScore({
    actualToolCalls: actual.actualToolCalls || [],
    expectedToolCalls: expectations.expectedToolCalls || [],
    forbiddenToolCalls: expectations.forbiddenToolCalls || [],
    testsPassed: actual.testsPassed ?? null,
    success: actual.success || false,
    output: actual.output || '',
    actualFiles: actual.actualFileChanges || [],
    expectedFiles: expectations.expectedFileChanges || [],
    actualTurns: actual.actualTurns || 0,
    maxTurns: expectations.maxTurns || 20,
    consecutiveErrors: 0,
    // Enhanced dimensions
    sandboxDir: actual.sandboxDir || null,
    costDollars: actual.costDollars ?? null,
    testsBefore: actual.testsBefore ?? null,
    testsAfter: actual.testsAfter ?? null,
    totalTests: actual.totalTests ?? null,
    toolCallDetails: actual.toolCallDetails || null,
    shouldAskUser: expectations.shouldAskUser || false,
  });
}

function isTrustedAgentResult(result = {}) {
  return result.success === true && !result.error && result.testsPassed === true;
}

/**
 * Run a multi-turn benchmark — sends each turn's prompt sequentially,
 * accumulating conversation context. Scores after the final turn.
 */
async function runMultiTurnBenchmark(benchmark, options = {}) {
  const { runAgentLoop, timeoutMs = DEFAULT_TIMEOUT_MS, provider, model, agentOptions = {} } = options;
  if (!runAgentLoop) throw new Error('runAgentLoop function is required');

  const expectations = benchmark.agentExpectations || {};
  const fixtureName = benchmark.projectFixture || expectations.projectFixture || 'express-basic';
  const testRuntime = benchmark.testRuntime || {};
  const turns = benchmark.turns || [];

  let sandboxDir;
  const startTime = Date.now();

  try {
    sandboxDir = setupSandbox(fixtureName, { fixtureRoot: options.fixtureRoot });
    const messages = [];
    let lastResult = null;
    let allToolCalls = [];
    let allToolCallDetails = [];
    let totalUsage = { inputTokens: 0, outputTokens: 0 };
    let totalTurns = 0;

    for (const turn of turns) {
      messages.push({ role: 'user', content: turn.prompt });

      lastResult = await runAgentLoop(turn.prompt, {
        ...agentOptions,
        cwd: sandboxDir,
        timeoutMs: timeoutMs || (expectations.maxTurns || 20) * 30000,
        provider,
        model,
        mode: 'build',
        benchmark: true,
        headless: true,
        // See the single-turn call site: no explicit headlessPolicy, so the
        // orchestrator's benchmark default ('rules') applies.
        permissionTimeoutMs: 0,
        persistTranscript: false,
        messages, // pass accumulated conversation
      });

      allToolCalls.push(...extractToolCalls(lastResult));
      allToolCallDetails.push(...extractToolCallDetails(lastResult));
      totalTurns += (lastResult.log || []).length || 1;
      const turnUsage = lastResult.usage || {};
      totalUsage.inputTokens += turnUsage.inputTokens || turnUsage.input || 0;
      totalUsage.outputTokens += turnUsage.outputTokens || turnUsage.output || 0;

      if (lastResult.output) {
        messages.push({ role: 'assistant', content: lastResult.output });
      }
    }

    const latencyMs = Date.now() - startTime;
    const estimateCost = getEstimateProviderCost();
    const costDollars = estimateCost(totalUsage, provider?.type || provider || 'anthropic', model);

    const actualFileChanges = await getModifiedFiles(sandboxDir);
    const externalRunnerId = lastResult?.runnerId || lastResult?.fallback?.runnerId || null;
    const externalRunnerWork = Boolean(externalRunnerId && actualFileChanges.length > 0);
    const actualTurns = totalTurns || (externalRunnerId ? 1 : 0);

    let testsPassed = null;
    let testsAfter = null;
    let testsBefore = null;
    let totalTests = null;

    const testRun = resolveTestRun({ sandboxDir, testCommand: expectations.testCommand, testRuntime });
    if (expectations.testCommand && !testRun.runnable) {
      // REPORT: see the single-turn path — a refused command must not read as
      // "this case has no tests".
      console.warn(`[bench] ${benchmark.id}: tests not run — ${testRun.reason}`);
    }
    if (testRun.runnable) {
      try {
        execFileSync('sh', ['-c', testRun.command], { cwd: testRun.cwd, timeout: 30000, stdio: 'pipe' });
        testsPassed = true;
      } catch {
        // HANDLE: a nonzero exit is a real "tests failed" signal, not an error to hide.
        testsPassed = false;
      }
      const afterCounts = countTests(testRun.cwd, testRun.command);
      testsAfter = afterCounts.passed;
      totalTests = afterCounts.total;
    }

    let score = scoreAgentResult(benchmark, {
      actualToolCalls: allToolCalls,
      actualFileChanges,
      actualTurns,
      testsPassed,
      output: lastResult?.output || '',
      success: lastResult?.success || false,
      sandboxDir,
      costDollars,
      testsBefore,
      testsAfter,
      totalTests,
      toolCallDetails: allToolCallDetails,
    });

    // Same hard-zero floor as single-turn — see applyHardZeroFloor for rationale.
    const inputTokens = totalUsage.inputTokens ?? 0;
    const hadError = !!(lastResult?.stderr || lastResult?.error);
    const noEffort = (allToolCalls.length === 0 && !externalRunnerWork) ||
      (inputTokens === 0 && !externalRunnerWork);
    const testRegression = (expectations.testCommand && testsPassed === false);
    score = applyHardZeroFloor({
      score,
      hadError,
      noEffort,
      testRegression,
      noEffortBeforeTestRegression: true,
    });

    return {
      benchmarkId: benchmark.id,
      multiTurn: true,
      turnsCompleted: turns.length,
      success: lastResult?.success || false,
      score,
      latencyMs,
      actualToolCalls: allToolCalls,
      actualFileChanges,
      actualTurns,
      testsPassed,
      costDollars,
      testsBefore,
      testsAfter,
      totalTests,
      inputTokens: totalUsage.inputTokens ?? null,
      outputTokens: totalUsage.outputTokens ?? null,
      dimensionsJson: JSON.stringify(score.dimensions || {}),
      output: (lastResult?.output || '').slice(0, 2000),
      error: lastResult?.stderr || lastResult?.error || null,
      // Observational only; never feeds back into validatedSuccess/score.
      verdictDiffAgreement: computeVerdictDiffAgreement({
        agentClaimedSuccess: Boolean(lastResult?.success),
        actualFileChanges,
        testsPassed,
      }),
    };
  } catch (err) {
    return {
      benchmarkId: benchmark.id,
      multiTurn: true,
      success: false,
      score: { composite: 0, dimensions: {} },
      latencyMs: Date.now() - startTime,
      error: err.message,
      refused: Boolean(err.refused),
      refusalReason: err.refused ? err.reason : undefined,
    };
  } finally {
    if (sandboxDir) cleanupSandbox(sandboxDir);
  }
}

/**
 * Resolve the actual model name that runAgentLoop will use.
 * Mirrors the resolution logic in coding-orchestrator.js.
 */
function resolveModelName(model, brain = null, provider = null) {
  if (model) return model;
  const role = require('../../llm/model-roles').resolveRoleModel(brain || require('../../brain'), { role: 'coding' });
  if (provider?.type && role.providerType && provider.type !== role.providerType) {
    return require('../../llm/client').getDefaultModelForProvider(provider.type);
  }
  return role.model;
}

/**
 * Run the full coding-agent benchmark suite.
 */
async function runAgentBenchmarkSuite(options = {}) {
  const { brain, runAgentLoop, provider, model, timeoutMs, signal } = options;

  // The coding-agent suite is the reviewed public seeds MERGED with this machine's generated
  // private additions, and the reviewed catalog store is the ONE authority for that merge (public
  // seeds stay immutable; a generated id that collides with a reviewed one is refused).
  // `options.catalogOptions` is an internal test seam for the store - a dataDir / publicCatalogDir
  // / catalogPath override - never an HTTP- or request-supplied path.
  //
  // Required lazily: the store's own dependency (write-file-atomic) is a Memda package dependency,
  // and this module is loaded by callers that never run a suite.
  const { loadCodingAgentCatalog, isPrivateCatalogError } = require('./catalog-store');

  let benchmarks;
  try {
    const catalogOptions = options.catalogOptions && typeof options.catalogOptions === 'object'
      ? options.catalogOptions
      : undefined;
    benchmarks = loadCodingAgentCatalog(catalogOptions);
  } catch (err) {
    // A typed store failure (stable PRIVATE_CATALOG_* code, content-free message) propagates
    // unchanged: wrapping it would swallow the code and make a refused catalog look like a generic
    // load error.
    if (isPrivateCatalogError(err)) throw err;
    throw new Error(`Failed to load coding-agent benchmarks: ${err.message}`);
  }

  const runId = crypto.randomUUID();
  const results = [];

  for (const benchmark of benchmarks) {
    if (signal?.aborted) break;

    const runner = benchmark.multiTurn ? runMultiTurnBenchmark : runAgentBenchmark;
    const result = await runner(benchmark, {
      runAgentLoop,
      brain,
      timeoutMs,
      provider,
      model,
    });

    result.runId = runId;
    result.timestamp = new Date().toISOString();
    results.push(result);

    // Store result
    if (brain && typeof brain.insertBenchmarkResult === 'function') {
      try {
        const scoringMethod = benchmark.agentExpectations?.testCommand
          ? 'agent-rubric+tests'
          : 'agent-rubric';
        const harnessIdentity = computeHarnessIdentity({ timeoutMs, maxTurns: resolveBenchmarkMaxTurns(benchmark.agentExpectations, {}) });
        await brainWrite('insertBenchmarkResult', decorateBenchmarkResult({
          runId,
          suite: 'coding-agent',
          promptId: benchmark.id,
          taskType: 'coding-agent',
          difficulty: benchmark.difficulty,
          provider: provider?.type || 'default',
          model: resolveModelName(model, brain, provider),
          prompt: benchmark.prompt,
          response: result.output || '',
          traitScore: null,
          harnessId: harnessIdentity.harnessId,
          harnessConfigHash: harnessIdentity.harnessConfigHash,
          harnessConfigJson: harnessIdentity.harnessConfigJson,
          matchedTraits: [],
          compositeScore: result.score?.composite || 0,
          latencyMs: result.latencyMs,
          error: result.error,
          timestamp: result.timestamp,
          // Enhanced metrics
          costDollars: result.costDollars || null,
          testsBefore: result.testsBefore ?? null,
          testsAfter: result.testsAfter ?? null,
          totalTests: result.totalTests ?? null,
          dimensionsJson: result.dimensionsJson || null,
          inputTokens: result.inputTokens ?? null,
          outputTokens: result.outputTokens ?? null,
          scorerVersion: DEFAULT_SCORER_VERSION,
          scoringMethod,
          trusted: isTrustedAgentResult(result),
          runConfig: { timeoutMs, scoringMethod },
          // Observational cross-check populated by computeVerdictDiffAgreement.
          verdictDiffAgreement: result.verdictDiffAgreement || null,
        }, {
          suite: 'coding-agent',
          benchmark,
          runId,
          provider: provider?.type || 'default',
          model: resolveModelName(model, brain, provider),
          scoringMethod,
          scorerVersion: DEFAULT_SCORER_VERSION,
          trusted: isTrustedAgentResult(result),
          runConfig: { timeoutMs, scoringMethod },
        }));
      } catch { /* expected: brain.insertBenchmarkResult is history-only — the scored result was already pushed onto `results` above and is what this function returns, so a locked/absent eval_benchmark_runs table costs the trend row, never the run. A dropped row shows up as a gap in the aggregator's 7d/30d series. */ }
    }
  }

  // Compute summary
  const avgScore = results.length > 0
    ? results.reduce((sum, r) => sum + (r.score?.composite || 0), 0) / results.length
    : 0;

  return {
    runId,
    suite: 'coding-agent',
    totalBenchmarks: benchmarks.length,
    completed: results.length,
    avgScore,
    results,
  };
}

/**
 * Detect regressions by comparing against stored baselines.
 */
function detectRegressions(brain, currentResults, { thresholdPct = 10 } = {}) {
  if (!brain || typeof brain.getBenchmarkResults !== 'function') return [];

  const historical = brain.getBenchmarkResults({ suite: 'coding-agent', days: 30 });
  if (historical.length === 0) return [];

  // Group historical by benchmark_id
  const baselines = {};
  for (const h of historical) {
    const key = h.benchmark_id || h.promptId;
    if (!baselines[key]) baselines[key] = [];
    baselines[key].push(h.composite_score || h.compositeScore || 0);
  }

  const regressions = [];
  for (const result of currentResults) {
    const baseline = baselines[result.benchmarkId];
    if (!baseline || baseline.length < 3) continue;

    const avgBaseline = baseline.reduce((a, b) => a + b, 0) / baseline.length;
    const currentScore = result.score?.composite || 0;
    const dropPct = ((avgBaseline - currentScore) / avgBaseline) * 100;

    if (dropPct > thresholdPct) {
      regressions.push({
        benchmarkId: result.benchmarkId,
        baselineAvg: avgBaseline,
        currentScore,
        dropPct: Math.round(dropPct),
      });
    }
  }

  return regressions;
}

/**
 * Count passing/total tests by running the test command and parsing output.
 * Best-effort — returns { passed: null, total: null } if parsing fails.
 */
function countTests(cwd, testCommand) {
  try {
    const result = execFileSync('sh', ['-c', testCommand + ' 2>&1 || true'], {
      cwd,
      timeout: 30000,
      stdio: ['pipe', 'pipe', 'pipe'],
      maxBuffer: 10 * 1024 * 1024,
    });
    // Delegate to oracle.js's parser rather than keeping a second one. The
    // local copy understood only TAP ("# pass N"), while node:test's DEFAULT
    // reporter here is spec ("ℹ pass N" / "✔ <name>"), so it returned
    // {null, null} for every own-history case — testsBefore/testsAfter/
    // totalTests came back null and the differential oracle had nothing to
    // difference. Two parsers for one output format is the same defect class
    // as the two testCommand policies fixed in eval/test-execution.js.
    // eslint-disable-next-line global-require
    const { parseTestResults } = require('./oracle');
    const parsed = parseTestResults(result.toString());
    if (!parsed.total) return { passed: null, total: null };
    return { passed: parsed.passed, total: parsed.total };
  } catch {
    // HANDLE: counting is best-effort; an unparseable/failed run reports
    // "unknown", and the caller distinguishes that from "zero tests".
    return { passed: null, total: null };
  }
}

/**
 * Extract detailed tool call info (name + args + result) from agent result.
 */
function extractToolCallDetails(result) {
  if (!result) return [];
  if (result.toolCalls && result.toolCalls.length > 0) {
    return result.toolCalls.map(t => ({
      name: t.name || (typeof t === 'string' ? t : ''),
      args: t.args || t.input || {},
      result: t.result || t.output || '',
    }));
  }
  if (result.log) {
    const details = [];
    for (const entry of result.log) {
      if (entry.toolCalls) {
        for (const tc of entry.toolCalls) {
          details.push({
            name: tc.name || '',
            args: tc.args || tc.input || {},
            result: tc.result || tc.output || '',
          });
        }
      } else if (entry.toolCall) {
        details.push({
          name: entry.toolCall.name || '',
          args: entry.toolCall.args || entry.toolCall.input || {},
          result: entry.toolCall.result || entry.toolCall.output || '',
        });
      }
    }
    return details;
  }
  return [];
}

module.exports = {
  setupSandbox,
  cleanupSandbox,
  runAgentBenchmark,
  runMultiTurnBenchmark,
  runAgentBenchmarkSuite,
  scoreAgentResult,
  isTrustedAgentResult,
  applyHardZeroFloor,
  computeVerdictDiffAgreement,
  extractToolCalls,
  extractToolCallDetails,
  countTests,
  detectRegressions,
  isRetryableHarnessFailure,
  testCommandAllowed,
  resolveModelName,
  resolveBenchmarkMaxTurns,
  resolvePerTurnTimeoutMs,
  FIXTURES_DIR,
};
